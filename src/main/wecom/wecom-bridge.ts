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
      reply: { account: this.deps.replyAccount }
    }
    await deliverLocalMessage(seam, this.deps.host(), key, deliveryId, input)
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
