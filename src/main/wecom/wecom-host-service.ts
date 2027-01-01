// Host lifecycle coordinator for WeCom smart bots: runs on Desktop and paired orca serve / orcad.
// Every configured bot runs its own runtime — connection, router, bridge and reply drainer — so the
// bots answer in parallel and each drains its own `wecom:<botId>` outbox bucket.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Bot } from '#shared/bot-types'
import { botWecomBots } from '#shared/bot-types'
import { BOT_WECOM_OFF, type ConnectorWecomBotStatus } from '#shared/connector-bot-wecom-contract'
import { createLocalReplyBinding } from '../local-connectors/disconnect-replies'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import type {
  ConversationEvent,
  ConversationSnapshot
} from '../external-conversations/external-conversation-events'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { rewatchLocal } from '../external-conversations/external-conversation-watch-audiences'
import {
  defaultWecomCredentialStorePath,
  WecomCredentialStore,
  type WecomBotCredential
} from './wecom-credential-store'
import {
  fitWecomMarkdown,
  parseWecomConversationExternalId,
  wecomReplyAccount,
  wecomSendTargetOf
} from './wecom-conversation'
import type { OutboundFileItem, OutboundFileSendResult } from '../local-connectors/outbound-files'
import { createWecomBridge, type WecomBridge } from './wecom-bridge'
import { WecomRouter } from './wecom-router'
import { WecomSendOverflowError } from './wecom-send-throttle'
import { WecomStateStore } from './wecom-state-store'
import { wecomConnectorOn } from './wecom-switch'
import { WecomWsManager, type WecomAck } from './wecom-ws-manager'

const SUBSCRIBE_BUDGET_MS = 15_000

/** Everything one WeCom bot link runs: its own connection, router, bridge and reply drainer. */
type BotRuntime = {
  wecomBotId: string
  orcaBotId: string
  cred: WecomBotCredential
  manager: WecomWsManager
  router: WecomRouter
  bridge: WecomBridge
  bindingId: string
  connected: boolean
}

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
  /** The outbound-file sender (`bot reply --file`): files route by the conversation's bot prefix. */
  readonly bridge = {
    sendFiles: async (
      externalId: string,
      replyId: string,
      files: readonly OutboundFileItem[]
    ): Promise<OutboundFileSendResult> => {
      const parsed = parseWecomConversationExternalId(externalId)
      const runtime = parsed?.botId
        ? this.runtimes.get(parsed.botId)
        : [...this.runtimes.values()].find((candidate) => candidate.connected)
      if (!runtime || !runtime.connected) {
        return { sent: 0, failed: 'unreachable' }
      }
      return runtime.bridge.sendFiles(externalId, replyId, files)
    }
  }
  /** One runtime per connected WeCom bot, keyed by the bot's WeCom id. */
  private readonly runtimes = new Map<string, BotRuntime>()
  private readonly isEnabled: () => boolean
  private readonly replies = createLocalReplyBinding('wecom', () => this.deps.replyJournal)
  private readonly subscribeWaiters = new Map<string, Set<(ack: WecomAck | null) => void>>()
  /** The one seam watch every bot shares; each event routes to its bot's bridge. */
  private unwatch: (() => void) | null = null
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
      // Every configured bot connects; one that fails stays offline and holds no other back.
      const verdict = await this.connectBot(cred, bot.id)
      if (!verdict.connected) {
        console.warn(
          '[wecom-host] bot did not connect',
          cred.botId,
          verdict.error ?? verdict.reason
        )
      }
    }
  }

  stop(): void {
    this.started = false
    // Map iteration tolerates teardownBot's deletions, so no snapshot copy is needed.
    for (const wecomBotId of this.runtimes.keys()) {
      this.teardownBot(wecomBotId)
    }
    this.replies.clear()
    if (!this.closed) {
      this.closed = true
      this.stateStore.close()
    }
  }

  /** Wakes every bot's drainer after the shared journal fills WeCom reply rows. */
  repliesFilled(): void {
    if (!this.isEnabled()) {
      return
    }
    for (const runtime of this.runtimes.values()) {
      void runtime.bridge.drainReplies()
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
    const runtime = this.startBotRuntime(cred, orcaBotId)
    const verdict = await this.waitSubscribeVerdict(
      cred.botId,
      this.deps.subscribeBudgetMs ?? SUBSCRIBE_BUDGET_MS
    )
    if (verdict.connected) {
      const link = this.linkOf(cred.botId)
      if (!link?.ownerUserId) {
        runtime.router.ensurePairingCode()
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

  /** Re-subscribes the live link without touching credentials or records; safe to call anytime. */
  reconnectBot(wecomBotId: string): { reconnected: boolean } {
    const runtime = this.runtimes.get(wecomBotId)
    if (!runtime) {
      return { reconnected: false }
    }
    runtime.manager.reconnectNow()
    return { reconnected: true }
  }

  async disconnectBot(
    wecomBotId: string,
    options: { deleteCredentials?: boolean } = {}
  ): Promise<void> {
    this.teardownBot(wecomBotId)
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
        const runtime = this.runtimes.get(link.botId)
        const pairingCode = runtime?.router.getActivePairingCode()
        states.push({
          wecomBotId: link.botId,
          botId: bot.id,
          ...(link.botName ? { botName: link.botName } : {}),
          ...(link.corpName ? { corpName: link.corpName } : {}),
          ...(link.ownerUserId ? { ownerUserId: link.ownerUserId } : {}),
          connected: runtime ? runtime.connected : (saved?.connected ?? false),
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
    const runtime = this.runtimes.get(wecomBotId)
    if (!runtime || !runtime.connected) {
      return { ok: false, error: 'not_connected' }
    }
    const target = wecomSendTargetOf(externalId)
    if (!target) {
      return { ok: false, error: 'invalid_ref' }
    }
    // One-off posts spend the same per-conversation budget as replies, so they queue on the bucket.
    let ack: WecomAck | null
    try {
      ack = await runtime.bridge.throttle.send(externalId, () =>
        runtime.manager.send('aibot_send_msg', {
          ...target,
          msgtype: 'markdown',
          markdown: { content: fitWecomMarkdown(content) }
        })
      )
    } catch (error) {
      if (!(error instanceof WecomSendOverflowError)) {
        throw error
      }
      console.warn(`[wecom-host] post dropped, chat rate budget full: ${externalId}`)
      return { ok: false, error: 'wecom_rate_limited' }
    }
    if (!ack) {
      return { ok: false, error: 'wecom_offline' }
    }
    return ack.errcode === 0
      ? { ok: true }
      : { ok: false, error: `wecom_send_refused_${ack.errcode}` }
  }

  /** Builds one bot's connection stack, replacing any previous runtime for the same bot. */
  private startBotRuntime(cred: WecomBotCredential, orcaBotId: string): BotRuntime {
    const previous = this.runtimes.get(cred.botId)
    // The router carries in-flight admissions, so a reconnect of the same bot keeps it.
    const router =
      previous && previous.orcaBotId === orcaBotId
        ? previous.router
        : this.createRouter(cred, orcaBotId)
    if (previous && previous.router !== router) {
      previous.router.clearBotMemory()
    }
    previous?.manager.stop()
    previous?.bridge.stop()
    const bindingId = randomUUID()
    this.replies.bind(wecomReplyAccount(cred.botId), bindingId)
    const orcaBot = () => this.deps.getBots().find((b) => b.id === orcaBotId) ?? null
    const manager = new WecomWsManager({
      botId: cred.botId,
      secret: cred.secret,
      onEvent: (frame) => {
        // Ack frames (they answer errcode, and may now carry a body) narrow out by their errcode field.
        if (!('errcode' in frame) && frame.cmd === 'aibot_msg_callback') {
          router.handleMessage(frame.body, frame.headers.req_id)
        } else if (!('errcode' in frame) && frame.cmd === 'aibot_event_callback') {
          router.handleEvent(frame.body, frame.headers.req_id)
        }
      },
      onStateChange: (connected) => this.handleConnectionState(cred.botId, connected),
      onSubscribeResult: (ack) => this.resolveSubscribeWaiters(cred.botId, ack)
    })
    const runtime: BotRuntime = {
      wecomBotId: cred.botId,
      orcaBotId,
      cred,
      manager,
      router,
      bridge: createWecomBridge({
        wecomBotId: cred.botId,
        seam: this.deps.seam,
        host: this.deps.host,
        getBot: orcaBot,
        getOwnerUserId: () => this.linkOf(cred.botId)?.ownerUserId,
        send: (cmd, body, timeoutMs) => manager.send(cmd, body, timeoutMs),
        sendWithReqId: (cmd, reqId, body, timeoutMs) =>
          manager.sendWithReqId(cmd, reqId, body, timeoutMs),
        replyJournal: this.replies.journal,
        getBotName: () => orcaBot()?.name,
        retryBaseMs: this.deps.outboxRetryBaseMs
      }),
      bindingId,
      connected: false
    }
    this.runtimes.set(cred.botId, runtime)
    manager.start()
    return runtime
  }

  /** One seam watch for all bots: each event routes to its own bot's bridge by the id prefix. */
  private watchSeam(): void {
    const seam = this.deps.seam()
    if (!seam) {
      return
    }
    this.unwatch = rewatchLocal(seam, this.deps.host(), this.unwatch, (event) => {
      void this.routeSeamEvent(event).catch((err: unknown) =>
        console.warn('[wecom-host] seam event error', err)
      )
    })
  }

  private async routeSeamEvent(event: ConversationSnapshot | ConversationEvent): Promise<void> {
    if (event.kind === 'snapshot' || event.conversation.source !== 'wecom') {
      return
    }
    const parsed = parseWecomConversationExternalId(event.conversation.externalId)
    const runtime = parsed?.botId
      ? this.runtimes.get(parsed.botId)
      : // A legacy bot-less conversation belongs to whichever bot is live.
        [...this.runtimes.values()].find((candidate) => candidate.connected)
    await runtime?.bridge.handleSeamEvent(event)
  }

  private resolveOrcaBot(cred: WecomBotCredential): Bot | null {
    const bots = this.deps.getBots()
    return (
      bots.find((b) => botWecomBots(b).some((link) => link.botId === cred.botId)) ??
      bots.find((b) => b.id === cred.orcaBotId) ??
      null
    )
  }

  /** The bot-record link for a WeCom bot id, from whichever Orca bot holds it. */
  private linkOf(wecomBotId: string) {
    for (const bot of this.deps.getBots()) {
      const link = botWecomBots(bot).find((entry) => entry.botId === wecomBotId)
      if (link) {
        return link
      }
    }
    return undefined
  }

  private createRouter(cred: WecomBotCredential, orcaBotId: string): WecomRouter {
    return new WecomRouter({
      botId: cred.botId,
      getBot: () => this.deps.getBots().find((b) => b.id === orcaBotId) ?? null,
      getOwnerUserId: () => this.linkOf(cred.botId)?.ownerUserId,
      respondText: (reqId, text) =>
        this.runtimes.get(cred.botId)?.bridge.respondText(reqId, text) ?? Promise.resolve(null),
      onOwnerPaired: (ownerUserId) => this.completeOwnerPairing(cred, orcaBotId, ownerUserId),
      onMessage: (target) => {
        this.watchSeam()
        void this.runtimes.get(cred.botId)?.bridge.dispatchInbound(target)
      },
      onEnterChat: (_event, reqId) => this.runtimes.get(cred.botId)?.bridge.handleEnterChat(reqId),
      onCardAction: (event, reqId) =>
        this.runtimes.get(cred.botId)?.bridge.handleCardAction(event, reqId),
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
    this.runtimes.get(cred.botId)?.router.clearPairingCode()
    await this.deps.onOwnerPaired?.(orcaBotId, cred.botId, ownerUserId)
    this.deps.onStateChanged?.()
  }

  private handleConnectionState(wecomBotId: string, connected: boolean): void {
    const runtime = this.runtimes.get(wecomBotId)
    if (!runtime) {
      return
    }
    runtime.connected = connected
    this.stateStore.updateBot(wecomBotId, { connected })
    if (connected) {
      this.watchSeam()
      void runtime.bridge.drainReplies()
    }
    this.deps.onStateChanged?.()
  }

  private resolveSubscribeWaiters = (wecomBotId: string, ack: WecomAck | null): void => {
    for (const waiter of this.subscribeWaiters.get(wecomBotId) ?? []) {
      waiter(ack)
    }
    if (ack && ack.errcode !== 0) {
      this.stateStore.updateBot(wecomBotId, {
        connected: false,
        lastError: `subscribe_refused_${ack.errcode}`
      })
      this.deps.onStateChanged?.()
    }
  }

  private waitSubscribeVerdict(wecomBotId: string, budgetMs: number): Promise<WecomConnectVerdict> {
    return new Promise((resolve) => {
      const waiters = this.subscribeWaiters.get(wecomBotId) ?? new Set()
      this.subscribeWaiters.set(wecomBotId, waiters)
      const settle = (verdict: WecomConnectVerdict) => {
        clearTimeout(budget)
        waiters.delete(waiter)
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
      waiters.add(waiter)
    })
  }

  private teardownBot(wecomBotId: string): void {
    const runtime = this.runtimes.get(wecomBotId)
    if (!runtime) {
      return
    }
    // Gone from the map first, so the manager's final state callback sees no stale runtime.
    this.runtimes.delete(wecomBotId)
    runtime.manager.stop()
    runtime.bridge.stop()
    runtime.router.clearBotMemory()
    if (this.runtimes.size === 0) {
      this.unwatch?.()
      this.unwatch = null
    }
  }
}
