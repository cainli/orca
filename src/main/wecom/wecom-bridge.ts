// Bridges WecomRouter events to ExternalConversationSeam and delegates reply outbox draining.
import { createHash } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import type { Bot } from '#shared/bot-types'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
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
  parseWecomConversationExternalId,
  wecomDeliveryId,
  wecomReplyAccount,
  wecomSendTargetOf
} from './wecom-conversation'
import { downloadWecomMedia } from './wecom-inbound-media'
import { uploadWecomMedia } from './wecom-outbound-media'
import { WecomReplyDrainer, type WecomSendFrame } from './wecom-reply-drainer'
import type { WecomInboundTarget } from './wecom-router'
import {
  WECOM_RESPOND_WINDOW_MS,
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

export type WecomRespondFrame = (
  cmd: WecomOutbound['cmd'],
  reqId: string,
  body?: unknown,
  timeoutMs?: number
) => Promise<WecomAck | null>

type WecomBridgeCore = {
  /** The outbox bucket this bot's replies drain under: `wecom:<wecomBotId>`. */
  replyAccount: string
  seam: () => ExternalConversationSeam | null
  host: () => ExternalConversationHost
  getBot: () => Bot | null
  send: WecomSendFrame
  /** Respond frames must carry the inbound callback's req_id, or the platform cannot place them. */
  sendWithReqId: WecomRespondFrame
  replyJournal?: () => ConnectorReplyJournal | null
  getBotName?: () => string | undefined
  retryBaseMs?: number
}

export type WecomBridgeDeps = Omit<WecomBridgeCore, 'replyAccount'> & {
  /** This bridge's WeCom bot, one instance per connected link. */
  wecomBotId: string
}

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

  constructor(deps: WecomBridgeCore) {
    this.deps = deps
    this.drainer = new WecomReplyDrainer({
      send: deps.send,
      account: deps.replyAccount,
      replyJournal: deps.replyJournal,
      getBotName: deps.getBotName,
      retryBaseMs: deps.retryBaseMs
    })
  }

  stop(): void {
    this.drainer.stop()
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
        const ack = await this.deps.send('aibot_send_msg', {
          ...target,
          msgtype: file.isImage ? 'image' : 'file',
          ...(file.isImage ? { image: { media_id: mediaId } } : { file: { media_id: mediaId } }),
          uuid: `${uuidPrefix}:${index}`
        })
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
    void this.respondText(target.callbackReqId, WORKING_HINT)
    // Downloads and decrypts before the turn opens, so the prompt already names what arrived.
    const attachments = await this.resolveAttachments(target, bot.agent)
    if (attachments.notice) {
      await this.sendNotice(key.externalId, attachments.notice)
    }
    const input: ConnectorStartInput = {
      agent: bot.agent,
      target: { kind: 'bot', botId: bot.id },
      prompt: formatInboundPromptWithAttachments([target.text], attachments.promptLines),
      asker: {
        userId: target.senderUserId,
        role: target.role,
        place: {
          kind: place.kind === 'group' ? 'group_message' : 'direct_message',
          id: place.id
        },
        text: target.text,
        context: []
      },
      reply: { account: this.deps.replyAccount },
      ...(attachments.inlineImagePaths.length > 0 ? { images: attachments.inlineImagePaths } : {})
    }
    await deliverLocalMessage(seam, this.deps.host(), key, deliveryId, input)
  }

  /** Resolves the message's media into prompt lines and inline image paths; empty without media. */
  private resolveAttachments(target: WecomInboundTarget, agent?: string) {
    if (!target.media?.length) {
      return { promptLines: [], inlineImagePaths: [] as string[], notice: null }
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
    const ack = await this.deps.send('aibot_send_msg', {
      ...target,
      msgtype: 'markdown',
      markdown: { content: text }
    })
    if (!ack || ack.errcode !== 0) {
      console.warn('[wecom-bridge] attachment notice was not delivered', ack?.errmsg ?? 'offline')
    }
  }

  /** The host's single seam watch routes each event here, by the conversation's bot prefix. */
  async handleSeamEvent(event: ConversationSnapshot | ConversationEvent): Promise<void> {
    if (event.kind === 'snapshot') {
      return
    }
    if (event.conversation.source !== 'wecom') {
      return
    }
    // Phase 2 posts only the finished reply; prompts and mid-turn activity stay inside Orca.
    if (event.kind === 'turn-ended') {
      await this.drainer.drain()
    }
  }
}

/** One bot's bridge: its reply rows bucket under `wecom:<botId>` and drain by themselves. */
export function createWecomBridge(deps: WecomBridgeDeps): WecomBridge {
  return new WecomBridge({ ...deps, replyAccount: wecomReplyAccount(deps.wecomBotId) })
}
