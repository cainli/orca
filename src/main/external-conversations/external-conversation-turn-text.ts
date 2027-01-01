import type { ExternalConversationLink } from '#shared/connectors/external-conversation-link'
import type { ConversationEvent } from './external-conversation-event-types'

// A stream preview refreshes slower than its source's edit limit and no faster than WeCom's own
// stream cadence: one telling per chat this far apart.
export const TURN_TEXT_MIN_GAP_MS = 2_000

// Only what telling reads, so anything that knows these can stand in for a chat's row and link.
type TextLink = {
  link: Pick<ExternalConversationLink, 'source' | 'externalId' | 'paneKey' | 'sessionId'>
  workspace: { worktreeId: string }
}

type Told = { turnId: number; text: string; at: number }

/**
 * What each told turn has said so far, told to its conversation as its session's journal moves with
 * the reply: at once when the last telling is old enough, else once the gap has passed, as the
 * whole accumulated answer reads then. A turn that ended is no longer told, so a word still waiting
 * for its gap never goes.
 */
export class ConversationTurnText {
  private readonly told = new Map<string, Told>()
  private readonly timers = new Map<string, { cancel: () => void }>()
  private readonly watching = new Map<string, () => void>()
  private readonly pending = new Set<string>()

  constructor(
    private readonly deps: {
      emit: (event: Extract<ConversationEvent, { kind: 'turn-text-delta' }>) => void
      /** The chat's running turn, once its conversation was told it started. */
      toldTurn: (paneKey: string) => number | null
      linkedFor: (paneKey: string) => TextLink | null
      subscribeSessionJournal?: (sessionId: string, observer: () => void) => () => void
      readTurnProse?: (sessionId: string) => Promise<string | null>
      setTimer: (run: () => void, delayMs: number) => { cancel: () => void }
      now?: () => number
    }
  ) {}

  observe(paneKey: string): void {
    const turnId = this.deps.toldTurn(paneKey)
    const linked = turnId === null ? null : this.deps.linkedFor(paneKey)
    if (turnId === null || !linked) {
      this.forget(paneKey)
      return
    }
    if (!this.deps.subscribeSessionJournal || !this.deps.readTurnProse) {
      return
    }
    this.watch(paneKey, linked.link.sessionId)
    this.tell(paneKey, turnId)
  }

  forget(paneKey: string): void {
    const timer = this.timers.get(paneKey)
    if (timer !== undefined) {
      timer.cancel()
      this.timers.delete(paneKey)
    }
    this.told.delete(paneKey)
    this.pending.delete(paneKey)
    this.unwatch(paneKey)
  }

  clear(): void {
    for (const timer of this.timers.values()) {
      timer.cancel()
    }
    this.timers.clear()
    this.told.clear()
    this.pending.clear()
    for (const unwatch of this.watching.values()) {
      unwatch()
    }
    this.watching.clear()
  }

  /** One journal watch per chat, so its reply's own moves tell it; gone once the turn is. */
  private watch(paneKey: string, sessionId: string): void {
    const unsubscribe = this.deps.subscribeSessionJournal?.(sessionId, () => {
      const turnId = this.deps.toldTurn(paneKey)
      if (turnId === null) {
        this.forget(paneKey)
        return
      }
      this.tell(paneKey, turnId)
    })
    if (unsubscribe) {
      this.watching.set(paneKey, unsubscribe)
    }
  }

  private unwatch(paneKey: string): void {
    this.watching.get(paneKey)?.()
    this.watching.delete(paneKey)
  }

  private tell(paneKey: string, turnId: number): void {
    // One read at a time per chat; a journal move during one re-tells on its own.
    if (this.pending.has(paneKey)) {
      return
    }
    this.pending.add(paneKey)
    void this.deps
      .readTurnProse?.(this.deps.linkedFor(paneKey)?.link.sessionId ?? '')
      .catch(() => null)
      .then((text) => {
        this.pending.delete(paneKey)
        const stillRunning = this.deps.toldTurn(paneKey)
        if (stillRunning !== turnId) {
          return
        }
        if (!text) {
          console.warn(`[connector-turn-text] prose unavailable pane=${paneKey} turn=${turnId}`)
          return
        }
        const last = this.told.get(paneKey)
        const sameTurn = last?.turnId === turnId
        if (sameTurn ? last.text === text : !text.trim()) {
          return
        }
        const now = (this.deps.now ?? Date.now)()
        const wait = sameTurn ? last.at + TURN_TEXT_MIN_GAP_MS - now : 0
        if (wait > 0) {
          if (!this.timers.has(paneKey)) {
            this.timers.set(
              paneKey,
              this.deps.setTimer(() => {
                this.timers.delete(paneKey)
                this.tell(paneKey, turnId)
              }, wait)
            )
          }
          return
        }
        this.told.set(paneKey, { turnId, text, at: now })
        const linked = this.deps.linkedFor(paneKey)
        if (linked) {
          console.warn(
            `[connector-turn-text] delta pane=${paneKey} turn=${turnId} len=${text.length}`
          )
          this.deps.emit({
            kind: 'turn-text-delta',
            conversation: { source: linked.link.source, externalId: linked.link.externalId },
            worktreeId: linked.workspace.worktreeId,
            paneKey: linked.link.paneKey,
            turnId,
            text
          })
        }
      })
  }
}
