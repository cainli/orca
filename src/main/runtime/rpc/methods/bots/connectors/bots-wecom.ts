// Host RPC methods for local WeCom setup: state, manual connect, disconnect and diagnostics.
import type {
  ConnectorWecomConnectResult,
  ConnectorWecomResult,
  ConnectorWecomState
} from '#shared/connector-bot-wecom-contract'
import { BOT_WECOM_OFF } from '#shared/connector-bot-wecom-contract'
import {
  BotWecomConnect,
  BotWecomDisconnect,
  BotWecomId
} from '#shared/rpc-contract/bots-connector-setup-params'
import type { RpcResultByMethod } from '#shared/rpc-contract/rpc-result-by-method'
import { botWecomBots } from '#shared/bot-types'
import {
  botShareScopeOf,
  endSignInWithAccess,
  requireStillFullAccess
} from '../../../../../bots/team-share/bot-share-chats'
import { botShareLocalConnectorAnswer } from '../../../../../bots/team-share/bot-share-connector-views'
import { resolveOrcaVersion } from '../../../../../connector-cloud/connector-diagnostics'
import { createLocalConnectorRpc } from '../../../../../connector-cloud/local-connector-host-rpc'
import type { RpcContext } from '../../../core'
import { defineMethod } from '../../../core'
import {
  WecomCredentialStore,
  type WecomBotCredential
} from '../../../../../wecom/wecom-credential-store'
import type { WecomHostService } from '../../../../../wecom/wecom-host-service'
import { saveAndConnectWecomBot } from '../../../../../wecom/wecom-setup-service'
import { wecomConnectorOn } from '../../../../../wecom/wecom-switch'

type WecomRpcResult<T> = ConnectorWecomResult<T>
const ok = <T>(value: T): WecomRpcResult<T> => ({ ok: true, value })
const fail = <T>(error: string): WecomRpcResult<T> => ({ ok: false, error })

const updateBot =
  (ctx: RpcContext) =>
  async (id: string, u: Parameters<typeof ctx.runtime.parts.bots.records.update>[1]) => {
    // Asked in its turn, as the edit is made: it may have waited.
    return await ctx.runtime.parts.bots.records.update(id, (saved) => {
      requireStillFullAccess(ctx)
      return typeof u === 'function' ? u(saved) : u
    })
  }

const wecomRpc = createLocalConnectorRpc<RpcContext, WecomHostService, WecomBotCredential>({
  offError: BOT_WECOM_OFF,
  isEnabled: wecomConnectorOn,
  getHost: (ctx) => ctx.runtime.parts.bots.wecomHost,
  getLifecycle: (ctx) => ctx.runtime.parts.bots.wecomHostLifecycle,
  isTeammate: (ctx) => botShareScopeOf(ctx) !== null,
  teammateAnswer: botShareLocalConnectorAnswer,
  overwriteCredentials: (filePath, cred) =>
    new WecomCredentialStore(filePath).overwriteWithBot(cred)
})

export const BOT_WECOM_METHODS = [
  defineMethod({
    name: 'bots.wecom.state',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: { class: 'scoped', hostWindow: 'none', member: false } },
    params: null,
    handler: async (_params, ctx): Promise<WecomRpcResult<ConnectorWecomState>> =>
      wecomRpc.readState(ctx, (host) => ({ bots: host.listBotStates() }), { bots: [] })
  }),
  defineMethod({
    name: 'bots.wecom.connect',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: { class: 'scoped', hostWindow: 'none', member: false } },
    params: BotWecomConnect,
    handler: (
      { botId, wecomBotId, secret, botName, corpName, replaceWecomBotId },
      ctx
    ): Promise<RpcResultByMethod['bots.wecom.connect']> =>
      wecomRpc.withSetupHost(
        ctx,
        async (host, recovery): Promise<WecomRpcResult<ConnectorWecomConnectResult>> => {
          // Checked before the secret is saved: a failed record update would orphan it, and saving
          // a bot id another agent holds would silently re-point it.
          const bots = ctx.runtime.parts.bots.records.list()
          const targetBot = bots.find((bot) => bot.id === botId)
          if (!targetBot) {
            return fail('bot_not_found')
          }
          if (replaceWecomBotId) {
            if (replaceWecomBotId !== wecomBotId) {
              return fail('wecom_bot_id_mismatch')
            }
            if (!botWecomBots(targetBot).some((link) => link.botId === replaceWecomBotId)) {
              return fail('wecom_bot_not_found')
            }
          }
          if (
            bots.some(
              (bot) =>
                bot.id !== botId && botWecomBots(bot).some((link) => link.botId === wecomBotId)
            )
          ) {
            return fail('wecom_bot_already_linked')
          }
          // Stops it before the secret is saved, as a cancelled scan: past that, linking has to finish.
          const ended = new AbortController()
          endSignInWithAccess(ctx, {
            ownerConnects: true,
            isOpen: () => !ended.signal.aborted,
            end: () => ended.abort(new Error('denied'))
          })
          try {
            ended.signal.throwIfAborted()
            return ok(
              await saveAndConnectWecomBot(
                host,
                updateBot(ctx),
                {
                  botId,
                  wecomBotId,
                  secret,
                  ...(botName ? { botName } : {}),
                  ...(corpName ? { corpName } : {}),
                  ...(replaceWecomBotId ? { replaceWecomBotId } : {})
                },
                recovery
              )
            )
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : 'connect_failed' }
          }
        }
      )
  }),
  defineMethod({
    name: 'bots.wecom.disconnect',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: { class: 'scoped', hostWindow: 'none', member: false } },
    params: BotWecomDisconnect,
    handler: ({ botId, wecomBotId }, ctx): Promise<RpcResultByMethod['bots.wecom.disconnect']> =>
      wecomRpc.withHost(ctx, async (host) => {
        const cred = await host.credentialStore.getBot(wecomBotId)
        if (cred && cred.orcaBotId && cred.orcaBotId !== botId) {
          return fail('bot_not_found')
        }
        const bot = ctx.runtime.parts.bots.records.list().find((entry) => entry.id === botId)
        if (!bot && !cred) {
          return fail('wecom_bot_not_found')
        }
        await host.disconnectBot(wecomBotId, { deleteCredentials: true })
        await updateBot(ctx)(botId, (saved) => ({
          wecomBots: (saved.wecomBots ?? []).filter((link) => link.botId !== wecomBotId),
          members: saved.members.filter(
            (m) => !(m.source === 'wecom' && m.workspaceId === wecomBotId)
          )
        })).catch((error: unknown) => {
          if (!(error instanceof Error && error.message === 'bot_not_found')) {
            throw error
          }
        })
        return ok(undefined)
      })
  }),
  defineMethod({
    name: 'bots.wecom.reconnect',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: { class: 'scoped', hostWindow: 'none', member: false } },
    params: BotWecomId,
    handler: ({ wecomBotId }, ctx): Promise<RpcResultByMethod['bots.wecom.reconnect']> =>
      wecomRpc.withHost(ctx, async (host) => {
        const cred = await host.credentialStore.getBot(wecomBotId)
        if (!cred) {
          return fail('wecom_bot_not_found')
        }
        return ok(host.reconnectBot(wecomBotId))
      })
  }),
  defineMethod({
    name: 'bots.wecom.exportDiagnostics',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: { class: 'scoped', hostWindow: 'none', member: false } },
    params: BotWecomId,
    handler: ({ wecomBotId }, ctx): Promise<RpcResultByMethod['bots.wecom.exportDiagnostics']> =>
      wecomRpc.withHost(ctx, async (host) => {
        const state = host.listBotStates().find((entry) => entry.wecomBotId === wecomBotId)
        if (!state) {
          return fail('wecom_bot_not_found')
        }
        // Secrets stay in the credential store: this bundle names states, never credentials.
        return ok({
          json: JSON.stringify(
            {
              wecomBotId: state.wecomBotId,
              botId: state.botId,
              botName: state.botName,
              corpName: state.corpName,
              paired: Boolean(state.ownerUserId),
              connected: state.connected,
              connectedAt: state.connectedAt,
              lastError: state.lastError,
              updatedAt: state.updatedAt,
              endpoint: 'wss://openws.work.weixin.qq.com',
              orcaVersion: resolveOrcaVersion()
            },
            null,
            2
          )
        })
      })
  })
]
