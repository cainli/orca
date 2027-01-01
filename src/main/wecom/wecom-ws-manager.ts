// One WeCom long connection per bot: subscribe once, 30s ping, bounded-backoff reconnect.
import WebSocket from 'ws'
import {
  WECOM_PING_INTERVAL_MS,
  WECOM_WS_URL,
  newReqId,
  parseWecomInbound,
  wecomFrame,
  type WecomInbound,
  type WecomOutbound
} from './wecom-protocol'

/** The ack's `body` rides as `data`: upload init/finish answer `upload_id`/`media_id` there. */
export type WecomAck = { errcode: number; errmsg?: string; data?: unknown }

export type WecomWsManagerOptions = {
  botId: string
  secret: string
  onEvent: (event: WecomInbound) => void
  onStateChange: (connected: boolean) => void
  /** Lets the setup flow await the subscribe verdict instead of polling connection state. */
  onSubscribeResult?: (ack: WecomAck | null) => void
}

const INITIAL_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 60_000
const ACK_TIMEOUT_MS = 10_000
// Bots of one chat that retry on the same beat kick each other off again; a bot-id-derived offset
// staggers where each bot's backoff starts.
const RECONNECT_STAGGER_MS = 3_000
// The server drops silent sockets; three unanswered pings mean ours is already gone.
const MAX_MISSED_PINGS = 3

/** A stable 0-3s offset from the bot id: the same bot staggers the same way every reconnect. */
export const wecomReconnectStaggerMs = (botId: string): number => {
  let hash = 0
  for (let index = 0; index < botId.length; index += 1) {
    hash = (hash * 31 + botId.charCodeAt(index)) >>> 0
  }
  return hash % RECONNECT_STAGGER_MS
}

type PendingAck = { timer: ReturnType<typeof setTimeout>; resolve: (ack: WecomAck | null) => void }

export class WecomWsManager {
  private ws: WebSocket | null = null
  private readonly pendingAcks = new Map<string, PendingAck>()
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly staggerMs: number
  private reconnectDelayMs: number
  private missedPings = 0
  private stopped = false
  private kickReclaims: number[] = []

  constructor(private readonly options: WecomWsManagerOptions) {
    this.staggerMs = wecomReconnectStaggerMs(options.botId)
    this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS + this.staggerMs
  }

  start(): void {
    this.stopped = false
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearTimers()
    this.closeSocket()
    this.options.onStateChange(false)
  }

  /** Drops the live socket and re-subscribes at once; credentials and records are untouched. */
  reconnectNow(): void {
    if (this.stopped) {
      return
    }
    this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS + this.staggerMs
    this.kickReclaims = []
    this.closeSocket()
    this.scheduleReconnect()
  }

  /** Resolves with the frame's ack matched by echoed req_id, or null when offline or timed out. */
  send(
    cmd: WecomOutbound['cmd'],
    body?: unknown,
    timeoutMs = ACK_TIMEOUT_MS
  ): Promise<WecomAck | null> {
    return this.sendWithReqId(cmd, newReqId(), body, timeoutMs)
  }

  /** Sends with a caller's req_id: respond/welcome frames carry an inbound callback's req_id through. */
  sendWithReqId(
    cmd: WecomOutbound['cmd'],
    reqId: string,
    body?: unknown,
    timeoutMs = ACK_TIMEOUT_MS
  ): Promise<WecomAck | null> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null)
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId)
        resolve(null)
      }, timeoutMs)
      timer.unref?.()
      this.pendingAcks.set(reqId, { timer, resolve })
      ws.send(wecomFrame({ cmd, reqId, body }))
    })
  }

  private connect(): void {
    if (this.stopped) {
      return
    }
    const ws = new WebSocket(WECOM_WS_URL)
    this.ws = ws
    ws.on('open', () => void this.subscribe(ws))
    ws.on('message', (data) => this.handleFrame(String(data)))
    ws.on('close', () => {
      // A replaced socket's late close must not steer or reschedule the current one.
      if (this.ws !== ws) {
        return
      }
      this.clearTimers()
      this.ws = null
      this.options.onStateChange(false)
      this.scheduleReconnect()
    })
    ws.on('error', (err) => {
      console.warn('[wecom-ws] connection error', err.message)
      ws.close()
    })
  }

  private async subscribe(ws: WebSocket): Promise<void> {
    const ack = await this.send('aibot_subscribe', {
      bot_id: this.options.botId,
      secret: this.options.secret
    })
    if (this.ws !== ws) {
      return
    }
    this.options.onSubscribeResult?.(ack)
    if (ack && ack.errcode === 0) {
      // Frequency-protected server-side: subscribe once per connection, never in a retry loop.
      this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS + this.staggerMs
      this.missedPings = 0
      this.options.onStateChange(true)
      this.pingTimer = setInterval(() => void this.ping(), WECOM_PING_INTERVAL_MS)
      this.pingTimer.unref?.()
      return
    }
    ws.close()
  }

  private async ping(): Promise<void> {
    const ack = await this.send('ping')
    if (!ack) {
      this.missedPings += 1
      if (this.missedPings >= MAX_MISSED_PINGS) {
        this.closeSocket()
      }
      return
    }
    this.missedPings = 0
  }

  private handleFrame(raw: string): void {
    const frame = parseWecomInbound(raw)
    if (!frame) {
      return
    }
    const reqId = frame.headers?.req_id
    const pending = reqId ? this.pendingAcks.get(reqId) : undefined
    if (pending && 'errcode' in frame) {
      this.pendingAcks.delete(reqId!)
      clearTimeout(pending.timer)
      pending.resolve({
        errcode: frame.errcode,
        ...(frame.errmsg !== undefined ? { errmsg: frame.errmsg } : {}),
        ...(frame.body !== undefined ? { data: frame.body } : {})
      })
      return
    }
    if (frame.cmd === 'aibot_msg_callback' || frame.cmd === 'aibot_event_callback') {
      try {
        this.options.onEvent(frame)
      } catch (error) {
        console.warn('[wecom-ws] inbound handler error', error)
      }
      // The platform's kick is soft: TCP stays and pings keep acking, but pushes go to the newest
      // subscriber. Only an immediate re-subscribe takes the push route back. Two live peers would
      // kick-loop, so past 5 reclaim attempts in a minute fall back to the slow backoff.
      if (
        frame.cmd === 'aibot_event_callback' &&
        'body' in frame &&
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the ack union member allows any cmd so typed narrowing cannot apply, and only the boolean eventtype is read
        (frame.body as { event?: { eventtype?: string } }).event?.eventtype === 'disconnected_event'
      ) {
        this.kickReclaims = this.kickReclaims.filter((t) => t > Date.now() - 60_000)
        this.kickReclaims.push(Date.now())
        const loopGuard = this.kickReclaims.length <= 5
        this.closeSocket()
        this.reconnectDelayMs = loopGuard
          ? INITIAL_RECONNECT_DELAY_MS + this.staggerMs
          : MAX_RECONNECT_DELAY_MS
        this.scheduleReconnect()
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return
    }
    const delay = this.reconnectDelayMs
    this.reconnectDelayMs = Math.min(delay * 2, MAX_RECONNECT_DELAY_MS)
    const timer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
    timer.unref?.()
    this.reconnectTimer = timer
  }

  private closeSocket(): void {
    const ws = this.ws
    this.ws = null
    if (!ws) {
      return
    }
    try {
      ws.close()
    } catch {
      // Best-effort close on a torn-down socket.
    }
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
    }
    this.pingTimer = null
    this.reconnectTimer = null
    this.missedPings = 0
    for (const { timer, resolve } of this.pendingAcks.values()) {
      clearTimeout(timer)
      resolve(null)
    }
    this.pendingAcks.clear()
  }
}
