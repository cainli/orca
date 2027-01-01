// The WeCom stream state machine: one inbound callback's req_id becomes one turn's stream channel,
// refreshed by the conversation's turn-text tellings until the turn ends.
import { fitWecomMarkdown } from './wecom-conversation'
import { WECOM_RESPOND_WINDOW_MS, wecomStreamBody, type WecomOutbound } from './wecom-protocol'
import type { WecomAck } from './wecom-ws-manager'

export type WecomRespondFrame = (
  cmd: WecomOutbound['cmd'],
  reqId: string,
  body?: unknown,
  timeoutMs?: number
) => Promise<WecomAck | null>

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

/** One bot's stream channels: the callback req_ids awaiting their turns and the live stream per
 *  chat. A turn whose agent never streams (no delta tellings) sends no stream frames at all. */
export class WecomStreams {
  private readonly pendingReqs = new Map<string, { reqId: string; at: number }>()
  private readonly streams = new Map<string, StreamState>()

  constructor(private readonly respond: WecomRespondFrame) {}

  clear(): void {
    this.pendingReqs.clear()
    this.streams.clear()
  }

  /** The callback's req_id stays this turn's stream channel until its first telling arms it. */
  rememberPending(externalId: string, reqId: string): void {
    for (const [id, pending] of this.pendingReqs) {
      if (Date.now() - pending.at > PENDING_REQ_TTL_MS) {
        this.pendingReqs.delete(id)
      }
    }
    this.pendingReqs.set(externalId, { reqId, at: Date.now() })
  }

  /** A wecom-initiated turn opened: its callback's req_id becomes its stream channel. */
  arm(externalId: string): void {
    const pending = this.pendingReqs.get(externalId)
    if (!pending) {
      console.warn(`[wecom-stream] not armed chat=${externalId}: no pending req`)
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
  async tellTurnText(externalId: string, turnId: number, text: string): Promise<void> {
    const state = this.streams.get(externalId)
    if (!state) {
      console.warn(`[wecom-stream] delta ignored chat=${externalId} turn=${turnId}: no stream`)
      return
    }
    if (state.failed || (state.turnId !== null && state.turnId !== turnId)) {
      return
    }
    const content = fitWecomMarkdown(text)
    if (Date.now() > state.deadlineAt || content === state.content) {
      return
    }
    let ack: WecomAck | null
    try {
      ack = await this.respond(
        'aibot_respond_msg',
        state.reqId,
        wecomStreamBody(String(turnId), content, false),
        WECOM_RESPOND_WINDOW_MS
      )
    } catch (error) {
      console.warn('[wecom-stream] frame failed', error)
      ack = null
    }
    if (!ack || ack.errcode !== 0) {
      console.warn(`[wecom-stream] frame rejected: errcode=${ack?.errcode} len=${content.length}`)
      state.failed = true
      return
    }
    state.turnId = turnId
    state.content = content
    state.opened = true
  }

  /** Ends the stream message; the whole reply still arrives through the outbox after it. */
  finish(externalId: string): void {
    const state = this.streams.get(externalId)
    this.streams.delete(externalId)
    if (!state || !state.opened) {
      return
    }
    void this.respond(
      'aibot_respond_msg',
      state.reqId,
      wecomStreamBody(String(state.turnId ?? 0), state.content, true),
      WECOM_RESPOND_WINDOW_MS
    ).catch((error: unknown) => console.warn('[wecom-stream] finish failed', error))
  }
}
