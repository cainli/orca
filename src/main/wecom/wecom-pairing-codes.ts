// In-memory manual-setup owner pairing codes with short TTL and brute-force attempt caps.
import { randomInt } from 'node:crypto'

export const DEFAULT_WECOM_PAIRING_CODE_TTL_MS = 60 * 60 * 1_000
export const MAX_WECOM_PAIRING_ATTEMPTS_PER_SENDER = 5
export const MAX_WECOM_PAIRING_ATTEMPTS_PER_CODE = 10
export const MAX_WECOM_PAIRING_CODES_PER_HOUR = 3
const MINT_WINDOW_MS = 60 * 60 * 1_000
// Only a message shaped like the shown command is a guess; an ordinary DM never counts.
const PAIRING_COMMAND = /^pair\s+(\d+)$/i

type BotPairing = {
  code?: { value: string; expiresAt: number; attempts: number }
  /** When each code of the last hour was minted: a burned code is not replaced for free. */
  mintedAt: number[]
  /** Wrong guesses per sender, kept across codes until the mint window is empty again. */
  senderAttempts: Map<string, number>
}

export class WecomPairingCodeBook {
  private readonly bots = new Map<string, BotPairing>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  private botOf(botId: string): BotPairing {
    let bot = this.bots.get(botId)
    if (!bot) {
      bot = { mintedAt: [], senderAttempts: new Map() }
      this.bots.set(botId, bot)
    }
    return bot
  }

  set(botId: string, code: string): void {
    const bot = this.botOf(botId)
    bot.code = {
      value: code.trim(),
      expiresAt: this.now() + DEFAULT_WECOM_PAIRING_CODE_TTL_MS,
      attempts: 0
    }
  }

  getActive(botId: string): string | undefined {
    const bot = this.bots.get(botId)
    if (bot?.code && this.now() > bot.code.expiresAt) {
      bot.code = undefined
    }
    return bot?.code?.value
  }

  /** The live code, or a new one while the hour's allowance lasts; undefined until it frees up. */
  ensure(botId: string): string | undefined {
    const active = this.getActive(botId)
    if (active) {
      return active
    }
    const bot = this.botOf(botId)
    const now = this.now()
    bot.mintedAt = bot.mintedAt.filter((at) => now - at < MINT_WINDOW_MS)
    if (bot.mintedAt.length >= MAX_WECOM_PAIRING_CODES_PER_HOUR) {
      return undefined
    }
    if (bot.mintedAt.length === 0) {
      bot.senderAttempts.clear()
    }
    bot.mintedAt.push(now)
    this.set(botId, String(randomInt(100_000, 1_000_000)))
    return bot.code?.value
  }

  clear(botId: string): void {
    this.bots.delete(botId)
  }

  consumeMatch(botId: string, senderUserId: string, text: string, hasOwner: boolean): boolean {
    const bot = this.bots.get(botId)
    if (!bot?.code) {
      return false
    }
    if (hasOwner || this.now() > bot.code.expiresAt) {
      bot.code = undefined
      return false
    }
    const guess = PAIRING_COMMAND.exec(text.trim())?.[1]
    const senderTries = bot.senderAttempts.get(senderUserId) ?? 0
    if (guess === undefined || senderTries >= MAX_WECOM_PAIRING_ATTEMPTS_PER_SENDER) {
      return false
    }
    if (guess === bot.code.value) {
      this.bots.delete(botId)
      return true
    }
    bot.code.attempts += 1
    bot.senderAttempts.set(senderUserId, senderTries + 1)
    if (bot.code.attempts >= MAX_WECOM_PAIRING_ATTEMPTS_PER_CODE) {
      bot.code = undefined
    }
    return false
  }
}
