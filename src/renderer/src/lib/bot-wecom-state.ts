// Each host's local WeCom bots, read on demand and shared across connector surfaces.
import {
  BOT_WECOM_OFF,
  type ConnectorWecomState
} from '../../../shared/connector-bot-wecom-contract'
import { BOT_SLACK_DESKTOP_ERRORS } from '../../../shared/connector-bot-slack-contract'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { botWecomCalls } from './bot-wecom-calls'
import { createConnectorHostState } from './connector-host-state'

export type BotWecomView =
  | { status: 'loading' }
  | { status: 'off' }
  | { status: 'ready'; wecom: ConnectorWecomState }
  | { status: 'failed'; error: string }

async function askWecom(hostId: ExecutionHostId): Promise<BotWecomView> {
  try {
    const result = await botWecomCalls(hostId).state()
    return result.ok
      ? { status: 'ready', wecom: result.value }
      : result.error === BOT_WECOM_OFF
        ? { status: 'off' }
        : { status: 'failed', error: result.error }
  } catch {
    return { status: 'failed', error: BOT_SLACK_DESKTOP_ERRORS.failed }
  }
}

const wecom = createConnectorHostState<BotWecomView>({
  loading: { status: 'loading' },
  ask: askWecom,
  shape: (cur) =>
    cur.status !== 'ready'
      ? null
      : JSON.stringify(
          cur.wecom.bots.map((bot) => [
            bot.wecomBotId,
            bot.botId,
            bot.connected,
            bot.ownerUserId,
            bot.pairingCode,
            bot.lastError
          ])
        ),
  returnUrl: () => null,
  // A failed read tries again too, so the card recovers once the host answers; off hosts are skipped.
  followBotsSettings: (view) => view.status === 'ready' || view.status === 'failed'
})

export const readBotWecom = wecom.read
export const refreshBotWecom = wecom.refresh
/** The host's WeCom bots, read when shown and again when one's connection changes. */
export const useBotWecom = wecom.useView
