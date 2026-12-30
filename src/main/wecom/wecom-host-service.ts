// Host lifecycle coordinator for WeCom smart bots: runs on Desktop and paired orca serve / orcad.
// Single bridge (and with it one reply drainer), one router, one live ws manager — the reply outbox
// account is constant 'wecom', so a second live bot could not have its replies drained.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Bot } from '#shared/bot-types'
import { botWecomBots } from '#shared/bot-types'
import { BOT_WECOM_OFF, type ConnectorWecomBotStatus } from '#shared/connector-bot-wecom-contract'
import { createLocalReplyBinding } from '../local-connectors/disconnect-replies'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import {
  defaultWecomCredentialStorePath,
  WecomCredentialStore,
  type WecomBotCredential
} from './wecom-credential-store'
import { fitWecomMarkdown, wecomReplyAccount, wecomSendTargetOf } from './wecom-conversation'
import { WecomBridge } from './wecom-bridge'
import { WecomRouter } from './wecom-router'
import { WecomStateStore } from './wecom-state-store'
import { wecomConnectorOn } from './wecom-switch'
import { WecomWsManager, type WecomAck } from './wecom-ws-manager'

const SUBSCRIBE_BUDGET_MS = 15_000

export type WecomConnectVerdict =
  | { connected: true }
  | { connected: false; reason: 'auth_error' | 'unreachable'; error?: string }

export type WecomOwnerPairedMetadata = {
  botName?: string
}

export type WecomHostServiceDeps = {
  userDataPath: string
  getBots: () => readonly Bot[]
  seam: () => ExternalConversationSeam | null
  host: () => ExternalConversationHost
  replyJournal?: () => ConnectorReplyJournal | null
  credentialStore?: WecomCredentialStore
  stateStore?: WecomStateStore
  isEnabled?: () => boolean
  now?: () => number
  subscribeBudgetMs?: number
  outboxRetryBaseMs?: number
  /** Writes the record link's owner; provided by the installer, like Lark's. */
  onOwnerPaired?: (
    botId: string,
    wecomBotId: string,
    ownerUserId: string,
    metadata?: WecomOwnerPairedMetadata
  ) => Promise<void>
  onStateChanged?: () => void
}

export class WecomHostService {
  readonly credentialStore: WecomCredentialStore
  readonly stateStore: WecomStateStore
  readonly bridge: WecomBridge
  /** One router per active WeCom bot link; rebuilt only when the active bot changes. */
  router: WecomRouter | null = null
  /** The live bot's connection, built per bot link and never shared across bots. */
  manager: WecomWsManager | null = null
  private readonly isEnabled: () => boolean
  private readonly replies = createLocalReplyBinding('wecom', () => this.deps.replyJournal)
  private readonly subscribeWaiters = new Set<(ack: WecomAck | null) => void>()
  private activeCred: { cred: WecomBotCredential; orcaBotId: string } | null = null
  private activeConnected = false
  private bindingId: string | null = null
  private stateLoaded = false
  private started = false
  private closed = false

  constructor(private readonly deps: WecomHostServiceDeps) {
    this.isEnabled = deps.isEnabled ?? wecomConnectorOn
    this.credentialStore =
      deps.credentialStore ??
      new WecomCredentialStore(defaultWecomCredentialStorePath(deps.userDataPath))
    this.stateStore =
      deps.stateStore ?? new WecomStateStore(join(deps.userDataPath, 'wecom-state.json'))
    this.bridge = new WecomBridge({
      seam: deps.seam,
      host: deps.host,
      getBot: () => this.activeOrcaBot(),
      send: (cmd, body, timeoutMs) =>
        this.manager ? this.manager.send(cmd, body, timeoutMs) : Promise.resolve(null),
      sendWithReqId: (cmd, reqId, body, timeoutMs) =>
        this.manager
          ? this.manager.sendWithReqId(cmd, reqId, body, timeoutMs)
          : Promise.resolve(null),
      wecomBotId: () => this.activeCred?.cred.botId ?? null,
      replyJournal: this.replies.journal,
      getBotName: () => this.activeOrcaBot()?.name,
      retryBaseMs: deps.outboxRetryBaseMs
    })
  }

  async start(): Promise<void> {
    if (this.started) {
      return
    }
    this.started = true
    if (!this.isEnabled()) {
      return
    }
    if (!this.stateLoaded) {
      this.stateLoaded = true
      await this.stateStore.load()
    }
    const validBotIds = new Set(this.deps.getBots().map((b) => b.id))
    for (const cred of await this.credentialStore.listBots()) {
      const bot = this.resolveOrcaBot(cred)
      if (!bot || !validBotIds.has(bot.id)) {
        continue
      }
      const verdict = await this.connectBot(cred, bot.id)
      // One live bot: the first configured link that subscribes wins, the rest stay idle.
      if (verdict.connected) {
        break
      }
    }
  }

  stop(): void {
    this.started = false
    this.teardownActive()
    this.replies.clear()
    if (!this.closed) {
      this.closed = true
      this.stateStore.close()
    }
  }

  /** Wakes the outbox drainer after the shared journal fills WeCom reply rows. */
  repliesFilled(): void {
    if (this.isEnabled()) {
      void this.bridge.drainReplies()
    }
  }

  /**
   * Connects (or reconnects with fresh secrets) one WeCom bot and waits for the subscribe verdict.
   * The verdict comes from the manager's own onSubscribeResult callback, bounded by a budget so a
   * socket that never opens cannot hang setup.
   */
  async connectBot(cred: WecomBotCredential, orcaBotId: string): Promise<WecomConnectVerdict> {
    if (this.closed || !this.isEnabled()) {
      return { connected: false, reason: 'unreachable', error: BOT_WECOM_OFF }
    }
    if (!this.stateLoaded) {
      this.stateLoaded = true
      await this.stateStore.load()
    }
    if (this.activeCred && this.activeCred.cred.botId !== cred.botId) {
      this.teardownActive()
    }
    if (!this.router) {
      this.router = this.createRouter(cred, orcaBotId)
    }
    this.activeCred = { cred, orcaBotId }
    this.activeConnected = false
    this.manager?.stop()
    this.bindingId = randomUUID()
    this.replies.bind(wecomReplyAccount(cred.botId), this.bindingId)
    this.manager = new WecomWsManager({
      botId: cred.botId,
      secret: cred.secret,
      onEvent: (frame) => {
        // The wire union's ack member carries `cmd: string`, so narrowing goes through `body`.
        if ('body' in frame && frame.cmd === 'aibot_msg_callback') {
          this.router?.handleMessage(frame.body, frame.headers.req_id)
        } else if ('body' in frame && frame.cmd === 'aibot_event_callback') {
          this.router?.handleEvent(frame.body, frame.headers.req_id)
        }
      },
      onStateChange: (connected) => this.handleConnectionState(cred.botId, connected),
      onSubscribeResult: (ack) => this.resolveSubscribeWaiters(ack)
    })
    this.manager.start()
    const verdict = await this.waitSubscribeVerdict(
      this.deps.subscribeBudgetMs ?? SUBSCRIBE_BUDGET_MS
    )
    if (verdict.connected) {
      const link = this.activeLink(cred.botId)
      if (!link?.ownerUserId) {
        this.router?.ensurePairingCode()
      }
    } else {
      this.stateStore.updateBot(cred.botId, {
        connected: false,
        ...(verdict.error ? { lastError: verdict.error } : {})
      })
      this.deps.onStateChanged?.()
    }
    return verdict
  }

  async disconnectBot(
    wecomBotId: string,
    options: { deleteCredentials?: boolean } = {}
  ): Promise<void> {
    if (this.activeCred?.cred.botId === wecomBotId) {
      this.teardownActive()
    }
    await this.replies.runWithDiscard(wecomReplyAccount(wecomBotId), async () => {
      if (options.deleteCredentials) {
        await this.credentialStore.deleteBot(wecomBotId)
        this.stateStore.clearBot(wecomBotId)
      }
    })
    this.deps.onStateChanged?.()
  }

  async forgetBot(orcaBotId: string): Promise<string[]> {
    const creds = await this.credentialStore.listBots()
    const linked = creds.filter((cred) => this.resolveOrcaBot(cred)?.id === orcaBotId)
    for (const cred of linked) {
      await this.disconnectBot(cred.botId, { deleteCredentials: true })
    }
    return linked.map((cred) => cred.botId)
  }

  listBotStates = (orcaBotId?: string): ConnectorWecomBotStatus[] => {
    const states: ConnectorWecomBotStatus[] = []
    for (const bot of this.deps.getBots()) {
      if (orcaBotId && bot.id !== orcaBotId) {
        continue
      }
      for (const link of botWecomBots(bot)) {
        const saved = this.stateStore.getBot(link.botId)
        const live = this.activeCred?.cred.botId === link.botId
        const pairingCode = live ? this.router?.getActivePairingCode() : undefined
        states.push({
          wecomBotId: link.botId,
          botId: bot.id,
          ...(link.botName ? { botName: link.botName } : {}),
          ...(link.corpName ? { corpName: link.corpName } : {}),
          ...(link.ownerUserId ? { ownerUserId: link.ownerUserId } : {}),
          connected: live ? this.activeConnected : (saved?.connected ?? false),
          ...(link.connectedAt ? { connectedAt: link.connectedAt } : {}),
          ...(saved?.lastError ? { lastError: saved.lastError } : {}),
          ...(pairingCode ? { pairingCode } : {}),
          ...(link.updatedAt ? { updatedAt: link.updatedAt } : {})
        })
      }
    }
    return states
  }

  /** One-off markdown post for chat actions; not the reply outbox path. */
  async postMarkdown(
    wecomBotId: string,
    externalId: string,
    content: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const manager = this.activeCred?.cred.botId === wecomBotId ? this.manager : null
    if (!manager || !this.activeConnected) {
      return { ok: false, error: 'not_connected' }
    }
    const target = wecomSendTargetOf(externalId)
    if (!target) {
      return { ok: false, error: 'invalid_ref' }
    }
    const ack = await manager.send('aibot_send_msg', {
      ...target,
      msgtype: 'markdown',
      markdown: { content: fitWecomMarkdown(content) }
    })
    if (!ack) {
      return { ok: false, error: 'wecom_offline' }
    }
    return ack.errcode === 0
      ? { ok: true }
      : { ok: false, error: `wecom_send_refused_${ack.errcode}` }
  }

  get activeWecomBotId(): string | null {
    return this.activeCred?.cred.botId ?? null
  }

  private activeOrcaBot = (): Bot | null => {
    const botId = this.activeCred?.orcaBotId
    return botId ? (this.deps.getBots().find((b) => b.id === botId) ?? null) : null
  }

  private activeLink(wecomBotId: string) {
    const bot = this.activeOrcaBot()
    return bot ? botWecomBots(bot).find((link) => link.botId === wecomBotId) : undefined
  }

  private resolveOrcaBot(cred: WecomBotCredential): Bot | null {
    const bots = this.deps.getBots()
    return (
      bots.find((b) => botWecomBots(b).some((link) => link.botId === cred.botId)) ??
      bots.find((b) => b.id === cred.orcaBotId) ??
      null
    )
  }

  private createRouter(cred: WecomBotCredential, orcaBotId: string): WecomRouter {
    return new WecomRouter({
      botId: cred.botId,
      getBot: () => this.deps.getBots().find((b) => b.id === orcaBotId) ?? null,
      getOwnerUserId: () => this.activeLink(cred.botId)?.ownerUserId,
      respondText: (reqId, text) => this.bridge.respondText(reqId, text),
      onOwnerPaired: (ownerUserId) => this.completeOwnerPairing(cred, orcaBotId, ownerUserId),
      onMessage: (target) => void this.bridge.dispatchInbound(target),
      onEnterChat: (_event, reqId) => this.bridge.handleEnterChat(reqId),
      onDisconnected: () => {
        this.stateStore.updateBot(cred.botId, {
          connected: false,
          lastError: 'disconnected_elsewhere'
        })
        this.deps.onStateChanged?.()
      },
      now: this.deps.now
    })
  }

  private async completeOwnerPairing(
    cred: WecomBotCredential,
    orcaBotId: string,
    ownerUserId: string
  ): Promise<void> {
    this.router?.clearPairingCode()
    await this.deps.onOwnerPaired?.(orcaBotId, cred.botId, ownerUserId)
    this.deps.onStateChanged?.()
  }

  private handleConnectionState(wecomBotId: string, connected: boolean): void {
    this.activeConnected = connected
    this.stateStore.updateBot(wecomBotId, { connected })
    if (connected) {
      this.bridge.startWatching(true)
      void this.bridge.drainReplies()
    }
    this.deps.onStateChanged?.()
  }

  private resolveSubscribeWaiters = (ack: WecomAck | null): void => {
    for (const waiter of this.subscribeWaiters) {
      waiter(ack)
    }
    if (ack && ack.errcode !== 0 && this.activeCred) {
      this.stateStore.updateBot(this.activeCred.cred.botId, {
        connected: false,
        lastError: `subscribe_refused_${ack.errcode}`
      })
      this.deps.onStateChanged?.()
    }
  }

  private waitSubscribeVerdict(budgetMs: number): Promise<WecomConnectVerdict> {
    return new Promise((resolve) => {
      const settle = (verdict: WecomConnectVerdict) => {
        clearTimeout(budget)
        this.subscribeWaiters.delete(waiter)
        resolve(verdict)
      }
      // No ack is not a verdict: the frame timed out and the manager reconnects, so keep waiting.
      const waiter = (ack: WecomAck | null) => {
        if (!ack) {
          return
        }
        settle(
          ack.errcode === 0
            ? { connected: true }
            : { connected: false, reason: 'auth_error', error: `subscribe_refused_${ack.errcode}` }
        )
      }
      const budget = setTimeout(
        () => settle({ connected: false, reason: 'unreachable', error: 'subscribe_timeout' }),
        budgetMs
      )
      budget.unref?.()
      this.subscribeWaiters.add(waiter)
    })
  }

  private teardownActive(): void {
    this.manager?.stop()
    this.manager = null
    this.activeCred = null
    this.activeConnected = false
    this.router?.clearBotMemory()
    this.router = null
    this.bridge.stop()
  }
}
