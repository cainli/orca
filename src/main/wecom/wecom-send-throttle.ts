// Per-conversation token bucket for WeCom chat messages (`aibot_send_msg`): every chat message a
// bot posts queues here, respond-window frames (same req_id updates) never do. WeCom allows 30
// messages per chat per minute; the bucket spends 25 to keep headroom, with a small burst capacity
// so multi-part replies still land together. Sends past the bucket wait in a bounded queue; sends
// past the queue are dropped loudly — the reply outbox retries dropped rows on its backoff, which
// lands in a fresh minute.
export const WECOM_SEND_BURST = 5
export const WECOM_SEND_PER_MINUTE = 25
export const WECOM_SEND_QUEUE_MAX = 20

const REFILL_INTERVAL_MS = 60_000 / WECOM_SEND_PER_MINUTE

/** Thrown (not queued) when a conversation's wait line is already at its cap; the message is dropped. */
export class WecomSendOverflowError extends Error {
  constructor(readonly externalId: string) {
    super(`wecom send queue full for ${externalId}; message dropped`)
    this.name = 'WecomSendOverflowError'
  }
}

type QueuedSend = {
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

type Bucket = {
  /** Whole tokens left; one is spent the moment a send dispatches. */
  tokens: number
  /** When the most recent token was granted; the next one accrues a refill interval later. */
  lastTokenAt: number
  queue: QueuedSend[]
  timer: ReturnType<typeof setTimeout> | null
}

export type WecomSendThrottleOptions = {
  now?: () => number
}

export class WecomSendThrottle {
  private readonly buckets = new Map<string, Bucket>()
  private readonly now: () => number

  constructor(options: WecomSendThrottleOptions = {}) {
    this.now = options.now ?? Date.now
  }

  /** Runs `send` as soon as the conversation's bucket has a token, else queues it (bounded). */
  send<T>(externalId: string, send: () => Promise<T>): Promise<T> {
    const bucket = this.bucketOf(externalId)
    this.refill(bucket)
    return new Promise<T>((resolve, reject) => {
      // FIFO fairness: once anything waits, a newcomer waits behind it too.
      if (bucket.queue.length === 0 && bucket.tokens >= 1) {
        bucket.tokens -= 1
        void send().then(resolve, reject)
        return
      }
      if (bucket.queue.length >= WECOM_SEND_QUEUE_MAX) {
        console.warn(`[wecom-send-throttle] ${externalId}: send queue full, dropping a message`)
        reject(new WecomSendOverflowError(externalId))
        return
      }
      bucket.queue.push({ run: send, resolve: (value) => resolve(value as T), reject })
      this.schedule(bucket)
    })
  }

  /** Forgets every bucket and its timers (bot teardown). */
  clear(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer)
      }
    }
    this.buckets.clear()
  }

  private bucketOf(externalId: string): Bucket {
    let bucket = this.buckets.get(externalId)
    if (!bucket) {
      bucket = { tokens: WECOM_SEND_BURST, lastTokenAt: this.now(), queue: [], timer: null }
      this.buckets.set(externalId, bucket)
    }
    return bucket
  }

  /** Moves whole tokens accrued since the last grant into the bucket, keeping the remainder. */
  private refill(bucket: Bucket): void {
    const granted = Math.floor((this.now() - bucket.lastTokenAt) / REFILL_INTERVAL_MS)
    if (granted <= 0) {
      return
    }
    bucket.lastTokenAt += granted * REFILL_INTERVAL_MS
    bucket.tokens = Math.min(WECOM_SEND_BURST, bucket.tokens + granted)
  }

  /** Retakes the queue after a send joins it: an armed timer is dropped when a token is already
   *  there, and a timerless bucket pumps straight away (first queued send after a spent burst). */
  private schedule(bucket: Bucket): void {
    if (bucket.timer) {
      this.refill(bucket)
      if (bucket.tokens < 1) {
        return
      }
      clearTimeout(bucket.timer)
      bucket.timer = null
    }
    this.pump(bucket)
  }

  /** Dispatches queued sends while tokens last, then parks on a timer for the next token. */
  private pump(bucket: Bucket): void {
    for (;;) {
      this.refill(bucket)
      const next = bucket.queue[0]
      if (!next) {
        return
      }
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1
        bucket.queue.shift()
        void next.run().then(next.resolve, next.reject)
        continue
      }
      const wait = Math.max(0, bucket.lastTokenAt + REFILL_INTERVAL_MS - this.now())
      const timer = setTimeout(() => {
        bucket.timer = null
        this.pump(bucket)
      }, wait)
      timer.unref?.()
      bucket.timer = timer
      return
    }
  }
}
