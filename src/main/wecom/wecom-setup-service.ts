// Host-side setup helpers for WeCom RPC methods (local and paired servers): manual connect only.
import type { Bot } from '#shared/bot-types'
import {
  BOT_WECOM_OFF,
  type ConnectorWecomBotStatus,
  type ConnectorWecomConnectResult
} from '../../shared/connector-bot-wecom-contract'
import type { LocalConnectorSetupRecovery } from '../connector-cloud/local-connector-host-rpc'
import type { WecomBotCredential } from './wecom-credential-store'
import type { WecomHostService } from './wecom-host-service'

type UpdateBotRecord = (
  botId: string,
  updater: (saved: Bot) => { wecomBots: NonNullable<Bot['wecomBots']> }
) => Promise<unknown>

export type WecomCredentialRecovery = LocalConnectorSetupRecovery<
  WecomHostService,
  WecomBotCredential
>

export async function saveAndConnectWecomBot(
  initialHost: WecomHostService | null,
  updateBotRecord: UpdateBotRecord,
  input: {
    botId: string
    wecomBotId: string
    secret: string
    botName?: string
    corpName?: string
    /** Rotate an existing link's secret in place; must match wecomBotId. */
    replaceWecomBotId?: string
  },
  recovery?: WecomCredentialRecovery
): Promise<ConnectorWecomConnectResult> {
  // Secret rotation updates the existing link in place; changing the bot id requires Remove + Add.
  if (input.replaceWecomBotId && input.replaceWecomBotId !== input.wecomBotId) {
    throw new Error('wecom_bot_id_mismatch')
  }
  if (!initialHost && !recovery) {
    throw new Error(BOT_WECOM_OFF)
  }
  const host =
    initialHost ??
    (await recovery!.overwriteAndStart({
      botId: input.wecomBotId,
      secret: input.secret,
      orcaBotId: input.botId,
      updatedAt: new Date().toISOString()
    }))
  const cred = await host.credentialStore.saveBot({
    botId: input.wecomBotId,
    secret: input.secret,
    orcaBotId: input.botId
  })
  const now = new Date().toISOString()
  await updateBotRecord(input.botId, (existing) => {
    const previous = (existing.wecomBots ?? []).find((link) => link.botId === input.wecomBotId)
    return {
      wecomBots: [
        ...(existing.wecomBots ?? []).filter((link) => link.botId !== input.wecomBotId),
        {
          botId: input.wecomBotId,
          updatedAt: now,
          connectedAt: now,
          ...(input.botName ? { botName: input.botName } : {}),
          ...(input.corpName ? { corpName: input.corpName } : {}),
          // A secret rotation keeps the link's paired owner.
          ...(previous?.ownerUserId ? { ownerUserId: previous.ownerUserId } : {})
        }
      ]
    }
  })
  // The subscribe ack is WeCom's credential probe: the secret is only checked by the platform.
  const verdict = await host.connectBot(cred, input.botId)
  if (!verdict.connected && verdict.reason === 'auth_error') {
    // A refused secret is useless: undo the save so no orphaned credential or dead link remains.
    await host.disconnectBot(input.wecomBotId, { deleteCredentials: true })
    await updateBotRecord(input.botId, (existing) => ({
      wecomBots: (existing.wecomBots ?? []).filter((link) => link.botId !== input.wecomBotId)
    })).catch(() => undefined)
    return { status: 'auth_error', error: verdict.error ?? 'subscribe_refused' }
  }
  if (!verdict.connected) {
    // The manager keeps its bounded reconnects, so a late platform answer still lands connected.
    return { status: 'unreachable', ...(verdict.error ? { error: verdict.error } : {}) }
  }
  const status = host
    .listBotStates(input.botId)
    .find((entry) => entry.wecomBotId === input.wecomBotId)
  if (status?.pairingCode) {
    return { status: 'pairing_needed', bot: status, pairingCode: status.pairingCode }
  }
  if (status) {
    return { status: 'connected', bot: status }
  }
  const bot: ConnectorWecomBotStatus = {
    wecomBotId: input.wecomBotId,
    botId: input.botId,
    connected: true,
    updatedAt: now,
    ...(input.botName ? { botName: input.botName } : {}),
    ...(input.corpName ? { corpName: input.corpName } : {})
  }
  return { status: 'connected', bot }
}
