// Conversation id helpers, mention strip, and outbound markdown fitting for WeCom.
import type { WecomMsgCallbackBody } from './wecom-protocol'

export type WecomConversationKey = { source: 'wecom'; externalId: string }

/**
 * The reply outbox account one WeCom bot drains under: `wecom:<botId>`. The bare `wecom` form is
 * the legacy single-bot bucket, kept so journal rows written before bot-scoped keys still drain.
 */
export const wecomReplyAccount = (wecomBotId: string | null | undefined): string =>
  wecomBotId ? `wecom:${wecomBotId}` : 'wecom'

/** `<wecomBotId>:group:<chatid>` or `<wecomBotId>:single:<userid>`; the router prefixes its own bot. */
export function wecomConversationExternalId(
  body: WecomMsgCallbackBody,
  wecomBotId: string
): string {
  return body.chattype === 'group' && body.chatid
    ? `${wecomBotId}:group:${body.chatid}`
    : `${wecomBotId}:single:${body.from.userid}`
}

export type ParsedWecomConversationExternalId = {
  /** The WeCom bot the conversation belongs to; null for the legacy bot-less format. */
  botId: string | null
  kind: 'group' | 'single'
  id: string
}

/** Reads `<botId>:group:<chatid>`; the legacy `group:<chatid>` parses with botId null. */
export function parseWecomConversationExternalId(
  externalId: string
): ParsedWecomConversationExternalId | null {
  for (const kind of ['group', 'single'] as const) {
    const mark = `:${kind}:`
    const at = externalId.indexOf(mark)
    if (at > 0) {
      const botId = externalId.slice(0, at)
      const id = externalId.slice(at + mark.length)
      return botId && id && !botId.includes(':') ? { botId, kind, id } : null
    }
    if (externalId.startsWith(`${kind}:`)) {
      const id = externalId.slice(kind.length + 1)
      return id ? { botId: null, kind, id } : null
    }
  }
  return null
}

/** `aibot_send_msg`'s target: a group chats by chatid (type 2), a single chat by userid (type 1). */
export function wecomSendTargetOf(externalId: string): { chatid: string; chat_type: 1 | 2 } | null {
  const parsed = parseWecomConversationExternalId(externalId)
  return parsed ? { chatid: parsed.id, chat_type: parsed.kind === 'group' ? 2 : 1 } : null
}

/** Group text arrives as "@RobotA hello robot"; single chat has no prefix. */
export function stripBotMention(content: string): string {
  return content.replace(/^@\S+\s*/, '').trim()
}

export const WECOM_MARKDOWN_MAX_BYTES = 20_480
const TRUNCATION_NOTE = '\n\n（内容超长，已截断，完整内容见 Orca）'

/** Cuts to WeCom's 20480-byte markdown cap on a codepoint boundary, with a pointer back to Orca. */
export function fitWecomMarkdown(content: string): string {
  if (Buffer.byteLength(content) <= WECOM_MARKDOWN_MAX_BYTES) {
    return content
  }
  const budget = WECOM_MARKDOWN_MAX_BYTES - Buffer.byteLength(TRUNCATION_NOTE)
  let lo = 0
  let hi = content.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(content.slice(0, mid)) <= budget) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  // A cut between the halves of a surrogate pair would post a replacement character.
  while (lo > 0 && content.charCodeAt(lo - 1) >= 0xd800 && content.charCodeAt(lo - 1) < 0xdc00) {
    lo -= 1
  }
  return content.slice(0, lo) + TRUNCATION_NOTE
}

export const wecomDeliveryId = (msgid: string): string => `wecom:${msgid}`
