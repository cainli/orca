// Bridges WecomRouter events to ExternalConversationSeam and delegates reply outbox draining.
import { createHash, randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import type { Bot } from '#shared/bot-types'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import { localSenderRole } from '../local-connectors/sender-role'
import { ConnectorPromptCards } from '../external-conversations/connector-prompt-cards'
import {
  InboundAttachmentError,
  formatInboundPromptWithAttachments,
  resolveInboundAttachments,
  type PlatformAttachmentAdapter
} from '../external-conversations/connector-inbound-attachments'
import type { OutboundFileItem, OutboundFileSendResult } from '../local-connectors/outbound-files'
import type {
  ConversationEvent,
  ConversationSnapshot
} from '../external-conversations/external-conversation-events'
import type { ConnectorStartInput } from '../external-conversations/external-conversation-types'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { deliverLocalMessage } from '../external-conversations/local-connector-admission'
import {
  fitWecomMarkdown,
  parseWecomConversationExternalId,
  wecomDeliveryId,
  wecomReplyAccount,
  wecomSendTargetOf
} from './wecom-conversation'
import { downloadWecomMedia } from './wecom-inbound-media'
import { uploadWecomMedia } from './wecom-outbound-media'
import { WecomReplyDrainer, type WecomSendFrame } from './wecom-reply-drainer'
import { WecomSendThrottle, WecomSendOverflowError } from './wecom-send-throttle'
import {
  postWecomPromptCard,
  retireWecomPromptCards,
  wecomPromptCardKey,
  type WecomPendingPrompt
} from './wecom-prompt-cards'
import type { WecomInboundTarget } from './wecom-router'
import {
  WECOM_RESPOND_WINDOW_MS,
  wecomCardActionOf,
  wecomStreamBody,
  wecomTemplateCardUpdateBody,
  type WecomEventCallbackBody,
  type WecomInboundMediaRef,
  type WecomOutbound
} from './wecom-protocol'
import type { WecomAck } from './wecom-ws-manager'

const WELCOME_TEXT = 'Hi, I am your Orca bot. Send me a task in a message and I will reply here.'
// Sent inside the callback's 5s respond window; the turn's own reply arrives via the outbox later.
const WORKING_HINT = 'Working on it — the reply will arrive in this chat.'
// Upload-media doc caps: images 10 MB, every other file 20 MB.
const IMAGE_OUT_MAX_BYTES = 10 * 1024 * 1024
const FILE_OUT_MAX_BYTES = 20 * 1024 * 1024
// A stream message must finish within this long of its first frame; past it the platform ends the
// message itself, so refreshing stops and only the outbox reply remains.
const STREAM_MAX_WINDOW_MS = 10 * 60_000
// A callback's req_id arms a turn's stream only so long as its turn can still start.
const PENDING_REQ_TTL_MS = 30 * 60_000

/** One turn's stream preview: the inbound callback it answers through, what was shown, whether the
 *  platform refused it. The turn's real reply still goes through the outbox whole. */
type StreamState = {
  reqId: string
  deadlineAt: number
  turnId: number | null
  content: string
  opened: boolean
  failed: boolean
}

export type WecomRespondFrame = (
  cmd: WecomOutbound['cmd'],
  reqId: string,
  body?: unknown,
  timeoutMs?: number
) => Promise<WecomAck | null>

type WecomBridgeCore = {
  /** The outbox bucket this bot's replies drain under: `wecom:<wecomBotId>`. */
  replyAccount: string
  /** This bridge's WeCom bot: its card keys and click roles name it. */
  wecomBotId: string
  seam: () => ExternalConversationSeam | null
  host: () => ExternalConversationHost
  getBot: () => Bot | null
  /** The paired owner's WeCom userid, when the bot has one; a click's role reads it. */
  getOwnerUserId?: () => string | null | undefined
  send: WecomSendFrame
  /** Respond frames must carry the inbound callback's req_id, or the platform cannot place them. */
  sendWithReqId: WecomRespondFrame
  replyJournal?: () => ConnectorReplyJournal | null
  getBotName?: () => string | undefined
  retryBaseMs?: number
}

export type WecomBridgeDeps = Omit<WecomBridgeCore, 'replyAccount'>

/** The aeskey rides the item id: it decrypts only that one media download. */
const WECOM_ATTACHMENT_ADAPTER: PlatformAttachmentAdapter<readonly WecomInboundMediaRef[]> = {
  listAttachments: (refs) =>
    refs.map((ref) => ({
      key: ref.url,
      name: ref.name ?? (ref.kind === 'image' ? 'image' : ref.kind === 'video' ? 'video' : 'file'),
      kind: ref.kind,
      ...(ref.sizeBytes !== undefined ? { sizeBytes: ref.sizeBytes } : {}),
      ...(ref.aeskey ? { id: ref.aeskey } : {})
    })),
  downloadAttachment: async (item, opts) => {
    if (!item.id) {
      throw new InboundAttachmentError('failed')
    }
    const bytes = await downloadWecomMedia(item.key, item.id, opts)
    if (bytes.byteLength > opts.maxBytes) {
      throw new InboundAttachmentError('too_large')
    }
    return bytes
  }
}

export class WecomBridge {
  private readonly deps: WecomBridgeCore
  private readonly drainer: WecomReplyDrainer
  /** The send budget every chat message of this bot shares; host one-off posts route through it too. */
  readonly throttle = new WecomSendThrottle()
  /** This turn's inbound callback req_id, remembered until its turn starts (and its stream arms). */
  private readonly pendingReqs = new Map<string, { reqId: string; at: number }>()
  private readonly streams = new Map<string, StreamState>()
  /** The posted prompt cards; their map keys carry the conversation, so buttons answer their own. */
  readonly promptCards = new ConnectorPromptCards<WecomPendingPrompt>(wecomPromptCardKey)

  constructor(deps: WecomBridgeCore) {
    this.deps = deps
    this.drainer = new WecomReplyDrainer({
      send: deps.send,
      throttle: this.throttle,
      account: deps.replyAccount,
      replyJournal: deps.replyJournal,
      getBotName: deps.getBotName,
      retryBaseMs: deps.retryBaseMs
    })
  }

  stop(): void {
    this.drainer.stop()
    this.throttle.clear()
    this.pendingReqs.clear()
    this.streams.clear()
    this.promptCards.clear()
  }

  drainReplies = (): Promise<void> => this.drainer.drain()

  /** The turn's reply goes through the outbox; this only tells the person the request was taken. */
  respondText(reqId: string, text: string): Promise<WecomAck | null> {
    return this.deps.sendWithReqId(
      'aibot_respond_msg',
      reqId,
      { msgtype: 'markdown', markdown: { content: text } },
      WECOM_RESPOND_WINDOW_MS
    )
  }

  /** enter_chat opens a 5s window: a welcome sent later is refused, so this is sent at once. */
  handleEnterChat(reqId: string): void {
    void this.deps.sendWithReqId(
      'aibot_respond_welcome_msg',
      reqId,
      { msgtype: 'text', text: { content: WELCOME_TEXT } },
      WECOM_RESPOND_WINDOW_MS
    )
  }

  /** Uploads each file to media and posts it; stops at the first refusal like the other connectors. */
  async sendFiles(
    externalId: string,
    replyId: string,
    files: readonly OutboundFileItem[]
  ): Promise<OutboundFileSendResult> {
    const target = wecomSendTargetOf(externalId)
    if (!target) {
      return { sent: 0, failed: 'unreachable' }
    }
    // Echoed back on a retried send so the platform can drop a duplicate it already took.
    const uuidPrefix = createHash('sha256').update(replyId).digest('hex').slice(0, 32)
    for (const [index, file] of files.entries()) {
      try {
        const bytes = Buffer.from(await (await openAsBlob(file.path)).arrayBuffer())
        const cap = file.isImage ? IMAGE_OUT_MAX_BYTES : FILE_OUT_MAX_BYTES
        if (bytes.byteLength > cap) {
          return { sent: index, failed: 'too_large' }
        }
        const mediaId = await uploadWecomMedia(this.deps.send, {
          buffer: bytes,
          filename: file.name,
          type: file.isImage ? 'image' : 'file'
        })
        const ack = await this.throttle.send(externalId, () =>
          this.deps.send('aibot_send_msg', {
            ...target,
            msgtype: file.isImage ? 'image' : 'file',
            ...(file.isImage ? { image: { media_id: mediaId } } : { file: { media_id: mediaId } }),
            uuid: `${uuidPrefix}:${index}`
          })
        )
        if (!ack) {
          return { sent: index, failed: 'unknown_outcome' }
        }
        if (ack.errcode !== 0) {
          return {
            sent: index,
            failed: 'rejected',
            ...(ack.errmsg ? { failedDetail: ack.errmsg } : {})
          }
        }
      } catch (error) {
        console.warn('[wecom-bridge] file send failed', error)
        if (error instanceof WecomSendOverflowError) {
          return { sent: index, failed: 'rejected', failedDetail: 'chat rate budget full' }
        }
        return {
          sent: index,
          failed: 'unreachable',
          ...(error instanceof Error && error.message ? { failedDetail: error.message } : {})
        }
      }
    }
    return { sent: files.length }
  }

  dispatchInbound = (target: WecomInboundTarget): Promise<void> =>
    this.dispatch(target).catch((error: unknown) =>
      console.warn('[wecom-bridge] could not dispatch inbound message', error)
    )

  private async dispatch(target: WecomInboundTarget): Promise<void> {
    const seam = this.deps.seam()
    const bot = this.deps.getBot()
    if (!seam || !bot) {
      return
    }
    const key = target.conversationKey
    const deliveryId = wecomDeliveryId(target.msgid)
    // A redelivery the seam already took (e.g. one replayed after a restart) opens no second turn.
    if (seam.receipts.known(key, deliveryId)) {
      return
    }
    const place = parseWecomConversationExternalId(key.externalId)
    if (!place) {
      return
    }
    // The callback's req_id stays this turn's stream channel until its first telling arms it.
    for (const [id, pending] of this.pendingReqs) {
      if (Date.now() - pending.at > PENDING_REQ_TTL_MS) {
        this.pendingReqs.delete(id)
      }
    }
    this.pendingReqs.set(key.externalId, { reqId: target.callbackReqId, at: Date.now() })
    void this.respondText(target.callbackReqId, WORKING_HINT)
    // Downloads and decrypts before the turn opens, so the prompt already names what arrived.
    const attachments = await this.resolveAttachments(target, bot.agent)
    if (attachments.notice) {
      await this.sendNotice(key.externalId, attachments.notice)
    }
    // The seam rebuilds its fenced prompt from asker.text, so attachment lines ride there (lark's
    // prepareLarkInboundMessage does the same); a bare prompt field never reaches the agent.
    const promptText = formatInboundPromptWithAttachments([target.text], attachments.promptLines)
    const input: ConnectorStartInput = {
      agent: bot.agent,
      target: { kind: 'bot', botId: bot.id },
      prompt: promptText,
      asker: {
        userId: target.senderUserId,
        role: target.role,
        place: {
          kind: place.kind === 'group' ? 'group_message' : 'direct_message',
          id: place.id
        },
        text: promptText,
        context: []
      },
      reply: { account: this.deps.replyAccount },
      ...(attachments.inlineImagePaths.length > 0 ? { images: attachments.inlineImagePaths } : {})
    }
    await deliverLocalMessage(seam, this.deps.host(), key, deliveryId, input)
  }

  /** Resolves the message's media into prompt lines and inline image paths; empty without media. */
  private async resolveAttachments(
    target: WecomInboundTarget,
    agent?: string
  ): Promise<{ promptLines: string[]; inlineImagePaths: string[]; notice: string | null }> {
    if (!target.media?.length) {
      return { promptLines: [], inlineImagePaths: [], notice: null }
    }
    return resolveInboundAttachments(WECOM_ATTACHMENT_ADAPTER, target.media, {
      agent,
      ensureChat: () => this.deps.host().chat?.ensure()
    })
  }

  /** Post-resolution notices miss the 5s respond window, so they ride a regular chat message. */
  private async sendNotice(externalId: string, text: string): Promise<void> {
    const target = wecomSendTargetOf(externalId)
    if (!target) {
      return
    }
    const ack = await this.throttle
      .send(externalId, () =>
        this.deps.send('aibot_send_msg', {
          ...target,
          msgtype: 'markdown',
          markdown: { content: text }
        })
      )
      .catch(() => null)
    if (!ack || ack.errcode !== 0) {
      console.warn(
        '[wecom-bridge] attachment notice was not delivered',
        ack?.errmsg ?? 'offline or dropped'
      )
    }
  }

  /** A send frame for one conversation: chat messages queue on its bucket, respond-window frames
   *  (same req_id updates) pass untouched. */
  private chatFrameFor(externalId: string): WecomSendFrame {
    return (cmd, body, timeoutMs) =>
      cmd === 'aibot_send_msg'
        ? this.throttle.send(externalId, () => this.deps.send(cmd, body, timeoutMs))
        : this.deps.send(cmd, body, timeoutMs)
  }

  /** The host's single seam watch routes each event here, by the conversation's bot prefix. */
  async handleSeamEvent(event: ConversationSnapshot | ConversationEvent): Promise<void> {
    if (event.kind === 'snapshot') {
      return
    }
    if (event.conversation.source !== 'wecom') {
      return
    }
    const { externalId } = event.conversation
    if (event.kind === 'turn-started') {
      this.armStream(externalId)
    }
    // Prompts and their retirement are the cards' own events; a turn-ended that retired none still
    // falls through to its reply drain.
    const chatSend = this.chatFrameFor(externalId)
    const handled = await this.promptCards.handle(event, {
      post: (prompt) => postWecomPromptCard(chatSend, externalId, prompt),
      retire: (cards, why) => retireWecomPromptCards(chatSend, cards, why),
      onShown: (promptId) =>
        this.deps.seam()?.promptShown({ source: 'wecom', externalId }, promptId)
    })
    if (handled) {
      return
    }
    if (event.kind === 'turn-text-delta') {
      await this.streamTurnText(externalId, event.turnId, event.text)
      return
    }
    if (event.kind === 'turn-ended') {
      this.finishStream(externalId)
      await this.drainer.drain()
    }
  }

  /** A tapped card answers its prompt through the seam, and the click's own 5s window confirms. */
  handleCardAction = (event: WecomEventCallbackBody, reqId: string): void => {
    void this.answerCardAction(event, reqId).catch((error: unknown) =>
      console.warn('[wecom-bridge] card action failed', error)
    )
  }

  private async answerCardAction(event: WecomEventCallbackBody, reqId: string): Promise<void> {
    const { taskId, buttonKey } = wecomCardActionOf(event)
    const externalId = this.externalIdOfCardEvent(event)
    const card = taskId && externalId ? this.promptCards.find(`${externalId}:${taskId}`) : undefined
    if (!card || !buttonKey) {
      await this.respondText(reqId, 'This prompt is no longer pending.')
      return
    }
    const bot = this.deps.getBot()
    const userId = event.from?.userid
    const seam = this.deps.seam()
    if (!bot || !userId || !seam) {
      return
    }
    const role =
      localSenderRole(bot, 'wecom', this.deps.wecomBotId, this.deps.getOwnerUserId?.(), userId) ??
      'member'
    const place = parseWecomConversationExternalId(card.externalId)
    const option = card.options.find(({ id }) => id === buttonKey)
    const delivery = await seam.answer(
      this.deps.host(),
      { source: 'wecom', externalId: card.externalId },
      card.promptId,
      buttonKey,
      {
        deliveryId: `prompt-answer:${card.promptId}:${randomUUID()}`,
        asker: {
          userId,
          role,
          place: {
            kind: place?.kind === 'group' ? 'group_message' : 'direct_message',
            id: place?.id ?? userId
          },
          text: option?.label ?? buttonKey,
          context: []
        },
        reply: { account: this.deps.replyAccount }
      }
    )
    if (delivery.outcome !== 'accepted') {
      await this.respondText(reqId, 'This prompt is no longer pending.')
      if (delivery.outcome === 'refused' && delivery.reason === 'prompt_not_pending') {
        this.promptCards.drop(card, false)
      }
      return
    }
    this.promptCards.drop(card)
    // The click's callback opens a 5s window: take the buttons off in place, or say it in words.
    const updated = await this.deps
      .sendWithReqId(
        'aibot_respond_update_msg',
        reqId,
        wecomTemplateCardUpdateBody({ taskId: card.promptId, mainTitle: 'Answered' }),
        WECOM_RESPOND_WINDOW_MS
      )
      .catch(() => null)
    if (!updated || updated.errcode !== 0) {
      await this.respondText(reqId, 'Answered — the reply will arrive in this chat.')
    }
  }

  /** The tapped card's conversation, rebuilt the way inbound messages name theirs. */
  private externalIdOfCardEvent(event: WecomEventCallbackBody): string | null {
    const userId = event.from?.userid
    if (event.chattype === 'group' && event.chatid) {
      return `${this.deps.wecomBotId}:group:${event.chatid}`
    }
    return userId ? `${this.deps.wecomBotId}:single:${userId}` : null
  }

  /** A wecom-initiated turn opened: its callback's req_id becomes its stream channel. A turn whose
   *  agent never streams (no delta tellings) sends no stream frames at all. */
  private armStream(externalId: string): void {
    const pending = this.pendingReqs.get(externalId)
    if (!pending) {
      return
    }
    this.pendingReqs.delete(externalId)
    this.streams.set(externalId, {
      reqId: pending.reqId,
      deadlineAt: Date.now() + STREAM_MAX_WINDOW_MS,
      turnId: null,
      content: '',
      opened: false,
      failed: false
    })
  }

  /** Replaces the stream message's content with the answer so far; a refusal closes this turn's
   *  stream (the outbox reply is unaffected). Refresh failures never block the reply. */
  private async streamTurnText(externalId: string, turnId: number, text: string): Promise<void> {
    const state = this.streams.get(externalId)
    if (!state || state.failed || (state.turnId !== null && state.turnId !== turnId)) {
      return
    }
    const content = fitWecomMarkdown(text)
    if (Date.now() > state.deadlineAt || content === state.content) {
      return
    }
    let ack: WecomAck | null
    try {
      ack = await this.deps.sendWithReqId(
        'aibot_respond_msg',
        state.reqId,
        wecomStreamBody(String(turnId), content, false),
        WECOM_RESPOND_WINDOW_MS
      )
    } catch (error) {
      console.warn('[wecom-bridge] stream frame failed', error)
      ack = null
    }
    if (!ack || ack.errcode !== 0) {
      console.warn(
        `[wecom-bridge] stream frame rejected: errcode=${ack?.errcode} len=${content.length}`
      )
      state.failed = true
      return
    }
    state.turnId = turnId
    state.content = content
    state.opened = true
  }

  /** Ends the stream message; the whole reply still arrives through the outbox after it. */
  private finishStream(externalId: string): void {
    const state = this.streams.get(externalId)
    this.streams.delete(externalId)
    if (!state || !state.opened) {
      return
    }
    void this.deps
      .sendWithReqId(
        'aibot_respond_msg',
        state.reqId,
        wecomStreamBody(String(state.turnId ?? 0), state.content, true),
        WECOM_RESPOND_WINDOW_MS
      )
      .catch((error: unknown) => console.warn('[wecom-bridge] stream finish failed', error))
  }
}

/** One bot's bridge: its reply rows bucket under `wecom:<botId>` and drain by themselves. */
export function createWecomBridge(deps: WecomBridgeDeps): WecomBridge {
  const { wecomBotId, ...rest } = deps
  return new WecomBridge({ ...rest, replyAccount: wecomReplyAccount(wecomBotId), wecomBotId })
}
