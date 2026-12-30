// Pure card-face state logic for a linked WeCom bot row and detail page.
import { translate } from '@/i18n/i18n'
import type { BotWecomView } from '@/lib/bot-wecom-state'
import type { BotWecomLink } from '../../../../../shared/bot-types'
import type { ConnectorWecomBotStatus } from '../../../../../shared/connector-bot-wecom-contract'
import type { BotConnectorStatus } from '../connectors/bot-connector-row-parts'
import {
  localConnectorStartupError,
  localConnectorStartupStatus
} from '../connectors/bot-connector-status'

export type WecomCardKind =
  | 'connected'
  | 'pairing-needed'
  | 'error'
  | 'credentials-unreadable'
  | 'host-start-failed'
  | 'off'
  | 'disconnected'
  | 'loading'

export type WecomCardFace = {
  kind: WecomCardKind
  description: string
  status: BotConnectorStatus | null
  live: ConnectorWecomBotStatus | null
}

export function wecomCardFace(link: BotWecomLink, view: BotWecomView): WecomCardFace {
  const description = link.botName ?? link.corpName ?? link.botId

  if (view.status === 'loading') {
    return {
      kind: 'loading',
      description,
      status: {
        label: translate('settings.bots.discordStatus.checking', 'Checking'),
        tone: 'neutral'
      },
      live: null
    }
  }
  const startupError = localConnectorStartupError(view)
  if (startupError) {
    return {
      ...localConnectorStartupStatus(startupError),
      description,
      live: null
    }
  }
  if (view.status !== 'ready') {
    return {
      kind: view.status === 'off' ? 'off' : 'disconnected',
      description,
      status: {
        label: translate(
          view.status === 'off' ? 'bots.wecom.card.off' : 'bots.wecom.card.disconnected',
          view.status === 'off' ? 'WeCom is turned off' : 'Not connected'
        ),
        tone: 'attention'
      },
      live: null
    }
  }
  const live = view.wecom.bots.find((bot) => bot.wecomBotId === link.botId) ?? null
  if (!live) {
    return {
      kind: 'disconnected',
      description,
      status: {
        label: translate('bots.wecom.card.notSetUp', 'Not set up'),
        tone: 'attention'
      },
      live: null
    }
  }
  const named = live.botName ?? description
  // The owner pairs by sending the code in a DM; until then the bot answers no one.
  if (!live.ownerUserId) {
    return {
      kind: 'pairing-needed',
      description: named,
      status: {
        label: translate('bots.wecom.card.pairingNeeded', 'Pairing needed'),
        tone: 'attention'
      },
      live
    }
  }
  if (!live.connected) {
    return {
      kind: 'error',
      description: named,
      status: {
        label: translate('bots.wecom.card.disconnected', 'Not connected'),
        tone: 'attention'
      },
      live
    }
  }
  return { kind: 'connected', description: named, status: null, live }
}
