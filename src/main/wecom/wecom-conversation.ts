// Conversation id helpers, mention strip, and outbound markdown fitting for WeCom.
import type { WecomMsgCallbackBody } from './wecom-protocol'

export type WecomConversationKey = { source: 'wecom'; externalId: string }

/** The reply outbox account every WeCom conversation drains under; phase 1 runs one bot per host service. */
export const WECOM_REPLY_ACCOUNT = 'wecom'

export const wecomReplyAccount = (): string => WECOM_REPLY_ACCOUNT

export function wecomConversationExternalId(body: WecomMsgCallbackBody): string {
  return body.chattype === 'group' && body.chatid
    ? `group:${body.chatid}`
    : `single:${body.from.userid}`
}

export function parseWecomConversationExternalId(
  externalId: string
): { id: string; chatType: 'single' | 'group' } | null {
  if (externalId.startsWith('group:')) {
    const id = externalId.slice('group:'.length)
    return id ? { id, chatType: 'group' } : null
  }
  if (externalId.startsWith('single:')) {
    const id = externalId.slice('single:'.length)
    return id ? { id, chatType: 'single' } : null
  }
  return null
}

/** `aibot_send_msg`'s target: a group chats by chatid (type 2), a single chat by userid (type 1). */
export function wecomSendTargetOf(externalId: string): { chatid: string; chat_type: 1 | 2 } | null {
  const parsed = parseWecomConversationExternalId(externalId)
  return parsed ? { chatid: parsed.id, chat_type: parsed.chatType === 'group' ? 2 : 1 } : null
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
