// Encrypted credential store for WeCom smart bots (botId + secret), one file for all bots.
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as z from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { connectorStateFolder } from '../bots/core/profile-state-root'
import { writeSealedConnectorCredentials } from '../connector-cloud/local-connector-host-lifecycle'
import { credentialFileIsAbsent, inCredentialFileOrder } from '../credentials/credential-file-io'
import {
  CredentialDecryptionError,
  readStoredCredentialToken,
  restrictCredentialFileToOwner,
  writeEncryptedCredential
} from '../credentials/integration-credential-file'
import { isFileMissing } from '#shared/errors/errno-code'

const WecomBotCredentialSchema = lazyZodSchema(() =>
  z.object({
    botId: z.string().min(1),
    secret: z.string().min(1),
    /** The Orca record this link serves; absent on entries saved before it was recorded. */
    orcaBotId: z.string().min(1).optional(),
    updatedAt: z.string().min(1)
  })
)

const WecomBotsFileSchema = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    bots: z.record(z.string().min(1), WecomBotCredentialSchema)
  })
)

export type WecomBotCredential = z.infer<typeof WecomBotCredentialSchema>

export type WecomBotCredentialInput = {
  botId: string
  secret: string
  orcaBotId?: string
  updatedAt?: string
}

export function defaultWecomCredentialStorePath(userDataPath?: string): string {
  return join(connectorStateFolder('wecom', userDataPath), 'apps.enc')
}

export class WecomCredentialStore {
  private readonly filePath: string

  constructor(filePath: string = defaultWecomCredentialStorePath()) {
    this.filePath = filePath
  }

  get path(): string {
    return this.filePath
  }

  listBots(): Promise<WecomBotCredential[]> {
    return this.serialized(async () => Object.values(await this.readMap()))
  }

  getBot(botId: string): Promise<WecomBotCredential | null> {
    return this.serialized(async () => (await this.readMap())[botId] ?? null)
  }

  saveBot(input: WecomBotCredentialInput): Promise<WecomBotCredential> {
    return this.serialized(async () => {
      const map = await this.readMap()
      const saved: WecomBotCredential = WecomBotCredentialSchema.parse({
        ...input,
        updatedAt: input.updatedAt ?? new Date().toISOString()
      })
      map[saved.botId] = saved
      await this.writeMap(map)
      return saved
    })
  }

  /** Atomically overwrites an unreadable store with a single validated bot entry. */
  overwriteWithBot(input: WecomBotCredentialInput): Promise<WecomBotCredential> {
    return this.serialized(async () => {
      const saved: WecomBotCredential = WecomBotCredentialSchema.parse({
        ...input,
        updatedAt: input.updatedAt ?? new Date().toISOString()
      })
      await writeSealedConnectorCredentials(
        'Wecom',
        this.filePath,
        JSON.stringify({ version: 1, bots: { [saved.botId]: saved } })
      )
      return saved
    })
  }

  deleteBot(botId: string): Promise<boolean> {
    return this.serialized(async () => {
      const map = await this.readMap()
      if (!(botId in map)) {
        return false
      }
      delete map[botId]
      await this.writeMap(map)
      return true
    })
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    return inCredentialFileOrder(`${this.filePath}.mutation`, operation)
  }

  private async readMap(): Promise<Record<string, WecomBotCredential>> {
    if (await credentialFileIsAbsent(this.filePath)) {
      return {}
    }
    const raw = await readFile(this.filePath)
    const token = await readStoredCredentialToken('Wecom', raw)
    if (!token) {
      return {}
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(token)
    } catch {
      throw new CredentialDecryptionError('Wecom')
    }
    const parsed = WecomBotsFileSchema.safeParse(parsedJson)
    if (!parsed.success) {
      throw new CredentialDecryptionError('Wecom')
    }
    return { ...parsed.data.bots }
  }

  private async writeMap(bots: Record<string, WecomBotCredential>): Promise<void> {
    if (Object.keys(bots).length === 0) {
      try {
        await unlink(this.filePath)
      } catch (error) {
        if (!isFileMissing(error)) {
          throw error
        }
      }
      return
    }
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      await chmod(dir, 0o700)
    } catch {
      // Best effort: the store works without the tightened dir mode, so ignore a refusal.
    }
    const payload = JSON.stringify({ version: 1, bots })
    await writeEncryptedCredential('Wecom', this.filePath, payload)
    await restrictCredentialFileToOwner(this.filePath)
  }
}
