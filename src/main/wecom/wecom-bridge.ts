// Bridges WecomRouter events to ExternalConversationSeam and delegates reply outbox draining.
import type { Bot } from '#shared/bot-types'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import type {
  ConversationEvent,
  ConversationSnapshot
} from '../external-conversations/external-conversation-events'
import type { ConnectorStartInput } from '../external-conversations/external-conversation-types'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { rewatchLocal } from '../external-conversations/external-conversation-watch-audiences'
import { deliverLocalMessage } from '../external-conversations/local-connector-admission'
import {
  parseWecomConversationExternalId,
  wecomDeliveryId,
  wecomReplyAccount
} from './wecom-conversation'
import { WecomReplyDrainer, type WecomSendFrame } from './wecom-reply-drainer'
import type { WecomInboundTarget } from './wecom-router'
import { WECOM_RESPOND_WINDOW_MS, type WecomOutbound } from './wecom-protocol'
import type { WecomAck } from './wecom-ws-manager'

const WELCOME_TEXT = 'Hi, I am your Orca bot. Send me a task in a message and I will reply here.'
// Sent inside the callback's 5s respond window; the turn's own reply arrives via the outbox later.
const WORKING_HINT = 'Working on it — the reply will arrive in this chat.'

export type WecomRespondFrame = (
  cmd: WecomOutbound['cmd'],
  reqId: string,
  body?: unknown,
  timeoutMs?: number
) => Promise<WecomAck | null>

export type WecomBridgeDeps = {
  seam: () => ExternalConversationSeam | null
  host: () => ExternalConversationHost
  getBot: () => Bot | null
  send: WecomSendFrame
  /** Respond frames must carry the inbound callback's req_id, or the platform cannot place them. */
  sendWithReqId: WecomRespondFrame
  /** The live WeCom bot, whose id buckets this bridge's reply outbox rows. */
  wecomBotId: () => string | null
  replyJournal?: () => ConnectorReplyJournal | null
  getBotName?: () => string | undefined
  retryBaseMs?: number
}

export class WecomBridge {
  private readonly deps: WecomBridgeDeps
  private readonly drainer: WecomReplyDrainer
  private unwatch: (() => void) | null = null

  constructor(deps: WecomBridgeDeps) {
    this.deps = deps
    this.drainer = new WecomReplyDrainer({
      send: deps.send,
      wecomBotId: deps.wecomBotId,
      replyJournal: deps.replyJournal,
      getBotName: deps.getBotName,
      retryBaseMs: deps.retryBaseMs
    })
  }

  /** `replay`: the bot just connected, so watch afresh (before releasing the old watch). */
  startWatching(replay = false): void {
    const seam = this.unwatch && !replay ? null : this.deps.seam()
    if (seam) {
      this.unwatch = rewatchLocal(seam, this.deps.host(), this.unwatch, (event) => {
        void this.handleSeamEvent(event).catch((err: unknown) =>
          console.warn('[wecom-bridge] seam event error', err)
        )
      })
    }
  }

  stop(): void {
    this.unwatch?.()
    this.unwatch = null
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
    this.startWatching()
    void this.respondText(target.callbackReqId, WORKING_HINT)
    const input: ConnectorStartInput = {
      agent: bot.agent,
      target: { kind: 'bot', botId: bot.id },
      prompt: target.text,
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
      reply: { account: wecomReplyAccount(this.deps.wecomBotId()) }
    }
    await deliverLocalMessage(seam, this.deps.host(), key, deliveryId, input)
  }

  private async handleSeamEvent(event: ConversationSnapshot | ConversationEvent): Promise<void> {
    if (event.kind === 'snapshot') {
      return
    }
    if (event.conversation.source !== 'wecom') {
      return
    }
    // Phase 1 posts only the finished reply; prompts and mid-turn activity stay inside Orca.
    if (event.kind === 'turn-ended') {
      await this.drainer.drain()
    }
  }
}
