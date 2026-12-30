// Drains filled WeCom rows from Orca's shared journal reply outbox with bounded backoff retry.
import type { JournalConnectorReplyRow } from '#shared/agent-session/journal/journal-connector-reply'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import {
  leaveLineOutdated,
  notifyLocalLeaveLineTaken
} from '../external-conversations/external-conversation-leave-lines'
import {
  drainLocalReplies,
  localReplyText
} from '../external-conversations/local-connector-replies'
import { fitWecomMarkdown, WECOM_MARKDOWN_MAX_BYTES, wecomSendTargetOf } from './wecom-conversation'
import { uploadWecomMedia } from './wecom-outbound-media'
import type { WecomSendThrottle } from './wecom-send-throttle'
import type { WecomAck } from './wecom-ws-manager'
import type { WecomOutbound } from './wecom-protocol'

const OUTBOX_PAGE_SIZE = 50
const RETRY_BASE_MS = 1_000
// The conversation budget is 30 posts/min, so a backed-off retry lands in a fresh minute.
const RETRY_MAX_MS = 30_000

type FilledRow = JournalConnectorReplyRow & { fill: NonNullable<JournalConnectorReplyRow['fill']> }

export type WecomSendFrame = (
  cmd: WecomOutbound['cmd'],
  body?: unknown,
  timeoutMs?: number
) => Promise<WecomAck | null>

export type WecomReplyDrainerDeps = {
  send: WecomSendFrame
  /** Chat messages (`aibot_send_msg`) queue on the conversation's token bucket. */
  throttle: WecomSendThrottle
  /** The outbox bucket this drainer reads: `wecom:<botId>` for its own bot. */
  account: string
  replyJournal?: () => ConnectorReplyJournal | null
  getBotName?: () => string | undefined
  retryBaseMs?: number
}

export class WecomReplyDrainer {
  private readonly deps: WecomReplyDrainerDeps
  private readonly retryBaseMs: number
  private running: Promise<void> | null = null
  private again = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryAttempt = 0

  constructor(deps: WecomReplyDrainerDeps) {
    this.deps = deps
    this.retryBaseMs = deps.retryBaseMs ?? RETRY_BASE_MS
  }

  stop(): void {
    this.clearRetryTimer()
    this.again = false
  }

  /** A wake during a drain makes it read again once done, so a row filled after its read isn't left owed. */
  drain(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    const run = (async () => {
      do {
        this.again = false
        await this.drainOnce()
      } while (this.again && !this.retryTimer)
    })().finally(() => {
      this.running = null
    })
    this.running = run
    return run
  }

  private clearRetryTimer(): void {
    clearTimeout(this.retryTimer ?? undefined)
    this.retryTimer = null
  }

  private scheduleRetry(): void {
    if (this.retryTimer) {
      return
    }
    const delayMs = Math.min(RETRY_MAX_MS, this.retryBaseMs * 2 ** this.retryAttempt)
    this.retryAttempt += 1
    const timer = setTimeout(() => {
      this.retryTimer = null
      void this.drain()
    }, delayMs)
    timer.unref?.()
    this.retryTimer = timer
  }

  private async drainOnce(): Promise<void> {
    const journal = this.deps.replyJournal?.()
    if (!journal) {
      return
    }
    const account = this.deps.account
    // Page with a cursor so rows that keep failing don't hide the rows behind them.
    let after: string | null = null
    let hadFailure = false
    for (;;) {
      let page: JournalConnectorReplyRow[]
      let pageLength: number
      try {
        page = await journal.readOwed(account, after, OUTBOX_PAGE_SIZE)
        pageLength = page.length
        after = page.at(-1)?.deliveryId ?? after
      } catch (error) {
        console.warn('[wecom-bridge] could not read reply outbox', error)
        this.scheduleRetry()
        return
      }
      await drainLocalReplies(
        journal,
        account,
        'wecom',
        page,
        (first) => this.deliverRow(first),
        (error) => {
          hadFailure = true
          console.warn('[wecom-bridge] reply delivery failed; will retry', error)
        },
        (first) =>
          notifyLocalLeaveLineTaken(
            'wecom',
            first.conversation.externalId,
            first.fill.turnStartedAt
          )
      )
      if (pageLength < OUTBOX_PAGE_SIZE) {
        break
      }
    }
    if (hadFailure) {
      this.scheduleRetry()
      return
    }
    this.retryAttempt = 0
  }

  /** True settles the row (sent, or nothing to send); a throw sends its group to the retry backoff. */
  private async deliverRow(first: FilledRow): Promise<boolean> {
    const { externalId } = first.conversation
    // A leave line an event already superseded is done without being sent.
    if (leaveLineOutdated({ source: 'wecom', externalId }, first)) {
      return true
    }
    const markdown = localReplyText(first.fill, this.deps.getBotName?.())
    // quiet / unattributed / stop_covered turns post nothing by design.
    if (markdown === null) {
      return true
    }
    const target = wecomSendTargetOf(externalId)
    if (!target) {
      // An unresolvable row would wedge everything behind it; drop it logged rather than loop.
      console.warn('[wecom-bridge] dropping reply for unknown conversation', externalId)
      return true
    }
    const truncated = fitWecomMarkdown(markdown)
    await this.sendMarkdown(externalId, target, truncated)
    // Over the cap the text is already cut, so the full reply rides a .md file when it can.
    if (Buffer.byteLength(markdown) > WECOM_MARKDOWN_MAX_BYTES) {
      await this.sendReplyFile(externalId, target, markdown)
    }
    return true
  }

  private async sendMarkdown(
    externalId: string,
    target: { chatid: string; chat_type: 1 | 2 },
    content: string
  ): Promise<void> {
    const ack = await this.deps.throttle.send(externalId, () =>
      this.deps.send('aibot_send_msg', {
        ...target,
        msgtype: 'markdown',
        markdown: { content }
      })
    )
    if (!ack) {
      throw new Error('wecom_offline')
    }
    if (ack.errcode !== 0) {
      throw new Error(`wecom_send_refused ${ack.errcode}: ${ack.errmsg ?? ''}`)
    }
  }

  /** Best-effort full-content file; failure leaves only the truncated text (phase-1 behavior). */
  private async sendReplyFile(
    externalId: string,
    target: { chatid: string; chat_type: 1 | 2 },
    markdown: string
  ): Promise<void> {
    try {
      const mediaId = await uploadWecomMedia(this.deps.send, {
        buffer: Buffer.from(markdown, 'utf8'),
        filename: 'orca-reply.md',
        type: 'file'
      })
      const ack = await this.deps.throttle.send(externalId, () =>
        this.deps.send('aibot_send_msg', {
          ...target,
          msgtype: 'file',
          file: { media_id: mediaId }
        })
      )
      if (!ack || ack.errcode !== 0) {
        throw new Error(ack ? `${ack.errcode}: ${ack.errmsg ?? ''}` : 'wecom_offline')
      }
    } catch (error) {
      console.warn('[wecom-bridge] long reply file upload failed; truncated text only', error)
    }
  }
}
