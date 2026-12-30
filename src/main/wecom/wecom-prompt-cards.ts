// WeCom prompt cards: the question's button_interaction body, its posting, and the retirement that
// takes its buttons back (in place within the card's 5s window, else as a short message).
import type { ConnectorPrompt } from '../../shared/connector-prompt-contract'
import type { PromptCardRetirement } from '../external-conversations/connector-prompt-cards'
import { wecomSendTargetOf } from './wecom-conversation'
import {
  WECOM_RESPOND_WINDOW_MS,
  wecomTemplateCardBody,
  wecomTemplateCardUpdateBody
} from './wecom-protocol'
import type { WecomSendFrame } from './wecom-reply-drainer'

// WeCom button labels are short; anything longer is cut, not wrapped.
const CARD_BUTTON_MAX_CHARS = 32
const CARD_TITLE_MAX_CHARS = 64
const CARD_SUBTITLE_MAX_CHARS = 600
const HANDLED_NOTICE = 'This question has been handled.'
const ANSWERED_TITLE = 'Answered'
const CLOSED_TITLE = 'No longer pending'

/** A prompt card this bot posted, keyed by its conversation and prompt so one bot's cards can
 *  never answer another's. */
export type WecomPendingPrompt = {
  externalId: string
  promptId: string
  sentAt: number
  options: readonly { id: string; label: string }[]
}

export const wecomPromptCardKey = (card: WecomPendingPrompt): string =>
  `${card.externalId}:${card.promptId}`

const cutCardText = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`

const cardTitleOf = (prompt: ConnectorPrompt): string =>
  prompt.kind === 'approval'
    ? cutCardText(`Approve ${prompt.tool}?`, CARD_TITLE_MAX_CHARS)
    : cutCardText(
        prompt.kind === 'question'
          ? (prompt.header ?? 'Your bot has a question')
          : 'Needs your attention in Orca',
        CARD_TITLE_MAX_CHARS
      )

const cardSubTitleOf = (prompt: ConnectorPrompt): string =>
  cutCardText(
    prompt.kind === 'approval'
      ? (prompt.summary ?? '')
      : prompt.kind === 'question'
        ? prompt.question
        : (prompt.text ?? ''),
    CARD_SUBTITLE_MAX_CHARS
  )

const cardButtonsOf = (prompt: ConnectorPrompt) =>
  (prompt.kind === 'unsupported' ? [] : prompt.options).map((option) => ({
    key: option.id,
    text: cutCardText(option.label, CARD_BUTTON_MAX_CHARS),
    ...(option.id === 'allow' || option.id === 'approve' ? { style: 'primary' as const } : {})
  }))

/** Posts the question as a button card; without options it says its words as a plain message.
 *  Returns the live card, or null when only words went out (nothing to retire then). */
export function postWecomPromptCard(
  send: WecomSendFrame,
  externalId: string,
  prompt: ConnectorPrompt
): Promise<WecomPendingPrompt | null> {
  return postCard(send, externalId, prompt)
}

async function postCard(
  send: WecomSendFrame,
  externalId: string,
  prompt: ConnectorPrompt
): Promise<WecomPendingPrompt | null> {
  const target = wecomSendTargetOf(externalId)
  if (!target) {
    return null
  }
  const buttons = cardButtonsOf(prompt)
  if (buttons.length === 0) {
    await sendNotice(send, externalId, cardSubTitleOf(prompt) || 'The agent is waiting in Orca.')
    return null
  }
  const ack = await send('aibot_send_msg', {
    ...target,
    ...wecomTemplateCardBody({
      taskId: prompt.promptId,
      mainTitle: cardTitleOf(prompt),
      subTitle: cardSubTitleOf(prompt),
      buttons
    })
  })
  if (!ack || ack.errcode !== 0) {
    // The words still reach the chat as a message; only the buttons are lost.
    await sendNotice(send, externalId, cardSubTitleOf(prompt) || cardTitleOf(prompt))
    return null
  }
  return {
    externalId,
    promptId: prompt.promptId,
    sentAt: Date.now(),
    options: buttons.map(({ key, text }) => ({ id: key, label: text }))
  }
}

/** Takes the buttons off a settled card: within its 5s window an update does it in place, past it
 *  a short message says so instead. Best-effort; the reply never waits on this. */
export async function retireWecomPromptCards(
  send: WecomSendFrame,
  cards: readonly WecomPendingPrompt[],
  why: PromptCardRetirement
): Promise<void> {
  for (const card of cards) {
    const target = wecomSendTargetOf(card.externalId)
    if (!target) {
      continue
    }
    const title = why.kind === 'closed' ? CLOSED_TITLE : ANSWERED_TITLE
    try {
      if (Date.now() - card.sentAt <= WECOM_RESPOND_WINDOW_MS) {
        const ack = await send(
          'aibot_respond_update_msg',
          wecomTemplateCardUpdateBody({ taskId: card.promptId, mainTitle: title })
        )
        if (ack && ack.errcode === 0) {
          continue
        }
      }
    } catch (error) {
      console.warn('[wecom-bridge] prompt card update failed', error)
    }
    await sendNotice(send, card.externalId, HANDLED_NOTICE)
  }
}

/** Post-resolution notices miss any respond window, so they ride a regular chat message. */
async function sendNotice(send: WecomSendFrame, externalId: string, text: string): Promise<void> {
  const target = wecomSendTargetOf(externalId)
  if (!target) {
    return
  }
  const ack = await send('aibot_send_msg', {
    ...target,
    msgtype: 'markdown',
    markdown: { content: text }
  }).catch(() => null)
  if (!ack || ack.errcode !== 0) {
    console.warn('[wecom-bridge] notice was not delivered', ack?.errmsg ?? 'offline or dropped')
  }
}
