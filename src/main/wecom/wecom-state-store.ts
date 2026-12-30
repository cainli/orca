// Non-secret per-bot WeCom state (names, connection state, last error); secrets live in apps.enc.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import * as z from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { isFileMissing } from '../../shared/errors/errno-code'

export type WecomBotState = {
  botId: string
  botName?: string
  corpName?: string
  connected?: boolean
  lastError?: string
  updatedAt: number
}

const WecomBotStateSchema = lazyZodSchema(() =>
  z.object({
    botId: z.string().min(1),
    botName: z.string().optional(),
    corpName: z.string().optional(),
    connected: z.boolean().optional(),
    lastError: z.string().optional(),
    updatedAt: z.number()
  })
)

const WecomStateSnapshotSchema = lazyZodSchema(() =>
  z.object({ version: z.literal(1), bots: z.array(WecomBotStateSchema) })
)

const DEFAULT_PERSIST_DEBOUNCE_MS = 50

function parseSnapshot(raw: string): { bots: WecomBotState[] } | 'corrupt' | 'newer' {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return 'corrupt'
  }
  const parsed = WecomStateSnapshotSchema.safeParse(json)
  if (parsed.success) {
    return { bots: parsed.data.bots }
  }
  const version = typeof json === 'object' && json !== null && 'version' in json ? json.version : 0
  return typeof version === 'number' && version > 1 ? 'newer' : 'corrupt'
}

export class WecomStateStore {
  private readonly filePath: string
  private readonly bots = new Map<string, WecomBotState>()
  private dirty = false
  private closed = false
  // Nothing is written until a load succeeds, so an unreadable file is never overwritten.
  private loaded = false
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private flushChain: Promise<void> = Promise.resolve()
  private lastWriteError: unknown = null
  private readonly persistDebounceMs: number

  constructor(filePath: string = ':memory:', options?: { persistDebounceMs?: number }) {
    this.filePath = filePath
    this.persistDebounceMs = options?.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS
  }

  get path(): string {
    return this.filePath
  }

  async load(): Promise<void> {
    if (this.filePath === ':memory:') {
      return
    }
    await this.readSnapshot()
    if (this.loaded && this.dirty) {
      this.schedulePersist()
    }
  }

  private async readSnapshot(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if (!isFileMissing(error)) {
        console.warn('[wecom] Failed to read state file; keeping it untouched:', error)
      }
      return
    }
    const snapshot = parseSnapshot(raw)
    if (typeof snapshot === 'string') {
      // Preserve unreadable or newer-version state files instead of overwriting them.
      await rename(this.filePath, `${this.filePath}.${snapshot}.bak`).catch(() => undefined)
      return
    }
    snapshot.bots.forEach((b) => this.bots.set(b.botId, b))
    this.loaded = true
  }

  getBot(botId: string): WecomBotState | null {
    const entry = this.bots.get(botId)
    return entry ? { ...entry } : null
  }

  listBots(): WecomBotState[] {
    return [...this.bots.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((entry) => ({ ...entry }))
  }

  updateBot(
    botId: string,
    patch: Partial<Omit<WecomBotState, 'botId' | 'updatedAt'>> & { updatedAt?: number }
  ): WecomBotState {
    const now = patch.updatedAt ?? Date.now()
    const existing = this.bots.get(botId)
    const next: WecomBotState = {
      botId,
      ...(existing?.botName !== undefined || patch.botName !== undefined
        ? { botName: patch.botName ?? existing?.botName }
        : {}),
      ...(existing?.corpName !== undefined || patch.corpName !== undefined
        ? { corpName: patch.corpName ?? existing?.corpName }
        : {}),
      ...(existing?.connected !== undefined || patch.connected !== undefined
        ? { connected: patch.connected ?? existing?.connected }
        : {}),
      ...(existing?.lastError !== undefined || patch.lastError !== undefined
        ? { lastError: patch.lastError ?? existing?.lastError }
        : {}),
      updatedAt: now
    }
    this.bots.set(botId, next)
    this.schedulePersist()
    return { ...next }
  }

  clearBot(botId: string): boolean {
    if (!this.bots.delete(botId)) {
      return false
    }
    this.schedulePersist()
    return true
  }

  async flush(options?: { throwOnError?: boolean }): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    if (options?.throwOnError && this.filePath !== ':memory:' && !this.loaded) {
      throw new Error('Wecom state store is not loaded')
    }
    if (this.dirty && this.loaded) {
      this.enqueuePersist()
    }
    await this.flushChain
    if (options?.throwOnError && this.lastWriteError !== null) {
      throw this.lastWriteError
    }
  }

  /** Writes what the debounce still holds, then stops persisting. */
  close(): void {
    void this.flush()
    this.closed = true
  }

  private schedulePersist(): void {
    if (this.filePath === ':memory:' || this.closed) {
      return
    }
    this.dirty = true
    if (this.persistTimer || !this.loaded) {
      return
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.enqueuePersist()
    }, this.persistDebounceMs)
    this.persistTimer.unref?.()
  }

  private enqueuePersist(): void {
    this.flushChain = this.flushChain
      .then(async () => {
        if (!this.dirty) {
          return
        }
        this.dirty = false
        await this.writeSnapshot()
        this.lastWriteError = null
      })
      .catch((error) => {
        this.dirty = true
        this.lastWriteError = error
        console.warn('[wecom] Failed to persist state file:', error)
      })
  }

  private async writeSnapshot(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({ version: 1, bots: [...this.bots.values()] })
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
  }
}
