// Inbound WeCom router: msgid dedupe, owner pairing, and admission over the shared local-connector gate.
import type { Bot } from '#shared/bot-types'
import { LocalConnectorAdmission } from '../local-connectors/admission'
import type { SenderRole } from '../local-connectors/sender-role'
import type { WecomAck } from './wecom-ws-manager'
import {
  stripBotMention,
  wecomConversationExternalId,
  type WecomConversationKey
} from './wecom-conversation'
import { WecomPairingCodeBook } from './wecom-pairing-codes'
import type {
  WecomEventCallbackBody,
  WecomInboundMediaRef,
  WecomMsgCallbackBody
} from './wecom-protocol'
import { wecomMediaRefsOf } from './wecom-protocol'

export { stripBotMention, wecomConversationExternalId }

/** One admitted message the bridge opens a turn for. */
export type WecomInboundTarget = {
  conversationKey: WecomConversationKey
  senderUserId: string
  /** Admission's verdict, carried as the asker role the turn opens with. */
  role: SenderRole
  text: string
  callbackReqId: string
  msgid: string
  /** Downloadable media riding with the text (image/file/video); the bridge resolves it. */
  media?: readonly WecomInboundMediaRef[]
}

export type WecomRouterDeps = {
  botId: string
  getBot: () => Bot | null
  /** The paired owner's WeCom userid on the bot record's link, or null while unpaired. */
  getOwnerUserId: () => string | null | undefined
  /** Replies inside the callback's respond window through this bot's connection. */
  respondText: (reqId: string, text: string) => Promise<WecomAck | null>
  onOwnerPaired: (ownerUserId: string, chatId: string) => Promise<void> | void
  onMessage: (target: WecomInboundTarget) => void
  onEnterChat: (event: WecomEventCallbackBody, reqId: string) => void
  /** A prompt card's button was tapped; its coordinates ride the event (read via wecomCardActionOf). */
  onCardAction?: (event: WecomEventCallbackBody, reqId: string) => void
  onDisconnected: () => void
  now?: () => number
}

/** msgid-based dedupe keeps at-least-once redelivery from opening two turns. */
const seenMsgIds = new Map<string, number>()
const DEDUPE_TTL_MS = 10 * 60_000

function dedupe(msgid: string): boolean {
  const now = Date.now()
  for (const [key, ts] of seenMsgIds) {
    if (now - ts > DEDUPE_TTL_MS) {
      seenMsgIds.delete(key)
    }
  }
  if (seenMsgIds.has(msgid)) {
    return true
  }
  seenMsgIds.set(msgid, now)
  return false
}

// One conversation's admissions run in arrival order, so its turns open in the order people asked.
async function inConversationOrder(
  map: Map<string, Promise<void>>,
  key: string,
  run: () => Promise<void>
): Promise<void> {
  const previous = map.get(key) ?? Promise.resolve()
  const current = previous
    .catch(() => undefined)
    .then(run)
    .finally(() => {
      if (map.get(key) === current) {
        map.delete(key)
      }
    })
  map.set(key, current)
  return current
}

const UNSUPPORTED_MSGTYPE_NOTICE =
  'This message type is not supported yet; send text, an image, or a file.'

export class WecomRouter {
  private readonly deps: WecomRouterDeps
  private readonly now: () => number
  private readonly admission: LocalConnectorAdmission
  private readonly pairingCodes = new WecomPairingCodeBook()
  private readonly conversations = new Map<string, Promise<void>>()

  constructor(deps: WecomRouterDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.admission = new LocalConnectorAdmission('wecom', { now: this.now })
  }

  setPairingCode = (code: string): void => this.pairingCodes.set(this.deps.botId, code)
  getActivePairingCode = (): string | undefined => this.pairingCodes.getActive(this.deps.botId)
  ensurePairingCode = (): string | undefined => this.pairingCodes.ensure(this.deps.botId)
  clearPairingCode = (): void => this.pairingCodes.clear(this.deps.botId)

  clearBotMemory(botId: string = this.deps.botId): void {
    this.pairingCodes.clear(botId)
    this.admission.clearAccount(botId)
    this.conversations.clear()
  }

  handleMessage(body: WecomMsgCallbackBody, reqId: string): void {
    if (dedupe(body.msgid)) {
      return
    }
    const bot = this.deps.getBot()
    if (!bot) {
      return
    }
    const isGroup = body.chattype === 'group'
    const media = wecomMediaRefsOf(body)
    // A voice message rides its transcript as plain text; nothing else readable means unsupported.
    const raw = body.msgtype === 'voice' ? (body.voice?.content ?? '') : (body.text?.content ?? '')
    const text = isGroup ? stripBotMention(raw) : raw.trim()
    if (body.msgtype !== 'text' && media.length === 0 && text.length === 0) {
      // Say so instead of dropping a mixed message or an untranscribed voice silently.
      void this.deps.respondText(reqId, UNSUPPORTED_MSGTYPE_NOTICE)
      return
    }
    const externalId = wecomConversationExternalId(body, this.deps.botId)
    inConversationOrder(this.conversations, externalId, async () => {
      if (!isGroup && !bot.paused && this.tryManualOwnerPairing(body, text, reqId)) {
        return
      }
      await this.routeAdmitted(bot, body, text, media, isGroup, reqId)
    }).catch((error: unknown) => console.warn('[wecom-router] inbound handling failed', error))
  }

  handleEvent(body: WecomEventCallbackBody, reqId: string): void {
    if (dedupe(body.msgid)) {
      return
    }
    if (body.event.eventtype === 'enter_chat') {
      this.deps.onEnterChat(body, reqId)
      return
    }
    if (body.event.eventtype === 'template_card_event') {
      this.deps.onCardAction?.(body, reqId)
      return
    }
    if (body.event.eventtype === 'disconnected_event') {
      // The manager reconnects on its own; this only says why the bot went quiet.
      console.warn('[wecom-router] the platform reported this bot disconnected elsewhere')
      this.deps.onDisconnected()
    }
    // feedback_event (read state, reactions) needs no answer and stays silent on purpose.
  }

  /** The pairing command counts only in a single chat, where nobody else reads the code. */
  private tryManualOwnerPairing(body: WecomMsgCallbackBody, text: string, reqId: string): boolean {
    const sender = body.from.userid
    if (
      !text ||
      !this.pairingCodes.consumeMatch(
        this.deps.botId,
        sender,
        text,
        Boolean(this.deps.getOwnerUserId())
      )
    ) {
      return false
    }
    void Promise.resolve(this.deps.onOwnerPaired(sender, body.chatid ?? sender)).then(() =>
      this.deps.respondText(reqId, PAIRED_NOTICE)
    )
    return true
  }

  // Read once its turn comes: the bot may have been paused or unpaired while this message waited.
  private async routeAdmitted(
    queuedBot: Bot,
    body: WecomMsgCallbackBody,
    text: string,
    media: readonly WecomInboundMediaRef[],
    isGroup: boolean,
    reqId: string
  ): Promise<void> {
    const bot = this.deps.getBot() ?? queuedBot
    const ownerId = this.deps.getOwnerUserId() ?? null
    const chatId = body.chatid ?? body.from.userid
    const decision = await this.admission.evaluateThread(bot, ownerId, {
      accountId: this.deps.botId,
      place: {
        kind: isGroup ? 'group' : 'dm',
        chatId,
        externalId: wecomConversationExternalId(body, this.deps.botId)
      },
      author: { id: body.from.userid },
      text,
      hasContent: text.length > 0 || media.length > 0,
      mentioned: isGroup
    })
    if (decision.kind === 'notice') {
      const sent = await this.deps.respondText(reqId, decision.text)
      if (!sent) {
        decision.releaseNotice()
      }
      return
    }
    if (decision.kind !== 'admit') {
      return
    }
    this.deps.onMessage({
      conversationKey: {
        source: 'wecom',
        externalId: wecomConversationExternalId(body, this.deps.botId)
      },
      senderUserId: body.from.userid,
      role: decision.role,
      text,
      callbackReqId: reqId,
      msgid: body.msgid,
      ...(media.length > 0 ? { media } : {})
    })
  }
}

const PAIRED_NOTICE = 'Paired. You are now the owner of this bot.'
