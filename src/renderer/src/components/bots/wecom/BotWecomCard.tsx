import React, { Suspense, useState } from 'react'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { useConfirmationDialog } from '@/lib/confirmation/confirmation-dialog-context'
import { WecomIcon } from '@/components/icons/WecomIcon'
import { useTranslate } from '@/i18n/use-translate'
import { refreshBotHost } from '@/lib/bot-catalog'
import { botWecomCalls } from '@/lib/bot-wecom-calls'
import { refreshBotWecom, useBotWecom } from '@/lib/bot-wecom-state'
import type { Bot, BotWecomLink } from '#shared/bot-types'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import { connectorDiagnosticsAction, runCardAction } from '../connectors/connector-card-actions'
import { BotConnectorNotice } from '../connectors/BotConnectorNotice'
import { BotAppBrandLogo } from '../apps/BotAppBrandLogo'
import { BotConnectorSection } from '../connectors/bot-connector-people'
import type { BotConnectorTitle } from '../connectors/bot-connector-titles'
import { BotConnectorRowFrame } from '../connectors/BotConnectorRow'
import { BotHowToAsk, HOW_TO_ASK_ESCAPED } from '../connectors/BotHowToAsk'
import { WhoCanAskInset } from '../access/BotWhoCanAskInsetList'
import { useBotComputerLabel } from '../hosts/use-bot-host-label'
import { CopyFieldRow } from '../lark/BotLarkSetupSteps'
import { wecomCardFace } from './bot-wecom-card-face'

const BotWecomSetupDialog = lazyWithRetry(() =>
  import('./BotWecomSetupDialog').then((module) => ({ default: module.BotWecomSetupDialog }))
)

const WECOM = { id: 'wecom', Icon: WecomIcon } as const

export function BotWecomCard(p: {
  bot: Bot
  link: BotWecomLink
  title?: BotConnectorTitle
  defaultOpen?: boolean
}): React.JSX.Element {
  const { bot, link, title, defaultOpen } = p
  const t = useTranslate()
  const confirm = useConfirmationDialog()
  const view = useBotWecom(bot.hostId)
  const face = wecomCardFace(link, view)
  const [busy, setBusy] = useState(false)
  // null: closed; 'add': another WeCom bot; 'replace': rotate this link's secret.
  const [dialog, setDialog] = useState<'add' | 'replace' | null>(null)
  const isLocal = bot.hostId === LOCAL_EXECUTION_HOST_ID
  const hostLabel =
    useBotComputerLabel(bot.hostId) ?? t('bots.wecom.card.thisComputer', 'this computer')

  const remove = async (): Promise<void> => {
    const ok = await confirm({
      title: t('bots.wecom.card.removeTitle', 'Remove {{name}} from WeCom?', {
        name: face.description
      }),
      description: t(
        'bots.wecom.card.removeNote',
        'Removing stops new work from WeCom and clears its credentials from {{host}}. It does not delete the bot in WeCom.',
        { host: hostLabel }
      ),
      confirmLabel: t('bots.wecom.card.removeConfirm', 'Remove'),
      confirmVariant: 'destructive'
    })
    if (!ok) {
      return
    }
    await runCardAction(setBusy, async () => {
      const res = await botWecomCalls(bot.hostId).disconnect({
        botId: bot.id,
        wecomBotId: link.botId
      })
      if (!res.ok) {
        toast.error(t('bots.wecom.card.removeFailed', 'Could not remove the WeCom bot.'))
        return
      }
      void refreshBotHost(bot.hostId)
      void refreshBotWecom(bot.hostId)
    })
  }

  // One row per WeCom bot, so the ⋯ menu adds the next one and the row opens its dialogs.
  const howToAsk = t(
    'bots.wecom.card.howToAsk',
    'Send a direct message to the bot, or mention it in a group to start a turn. A chat has to message the bot once before it can reply there.',
    HOW_TO_ASK_ESCAPED
  )
  const setUpAgain = t('bots.wecom.card.setUpAgain', 'Set up again')
  const unreadable = face.kind === 'credentials-unreadable'
  const lead =
    unreadable && bot.shareViewer ? (
      <BotConnectorNotice>
        {t(
          'bots.connector.credentialsUnreadableOwner',
          'Couldn’t read the saved credentials on {{host}}. The owner has to set it up again on that computer.',
          { host: hostLabel }
        )}
      </BotConnectorNotice>
    ) : unreadable ? (
      <BotConnectorNotice
        actionLabel={setUpAgain}
        disabled={busy}
        onAction={() => setDialog('replace')}
      >
        {t(
          'bots.wecom.card.credentialsUnreadableDetail',
          'Couldn’t read the saved WeCom credentials on {{host}}. They may have been saved by another copy of Orca. Setting it up again replaces saved WeCom bots for all agents here.',
          { host: hostLabel }
        )}
      </BotConnectorNotice>
    ) : face.kind === 'host-start-failed' ? (
      <BotConnectorNotice>
        {t(
          'bots.wecom.card.hostStartFailedDetail',
          'Couldn’t start WeCom on {{host}}. Check file permissions or restart Orca.',
          { host: hostLabel }
        )}
      </BotConnectorNotice>
    ) : face.kind === 'off' ? (
      <BotConnectorNotice>
        {t('bots.wecom.card.offDetail', 'WeCom is turned off in Orca’s connector settings.')}
      </BotConnectorNotice>
    ) : face.kind === 'pairing-needed' && face.live?.pairingCode ? (
      <BotConnectorNotice
        actionLabel={t('bots.wecom.card.checkAgain', 'Check again')}
        disabled={busy}
        onAction={() => void refreshBotWecom(bot.hostId)}
      >
        <div className="space-y-2">
          <p>
            {t(
              'bots.wecom.card.pairingPrompt',
              'Send this command in a direct message to the bot in WeCom so Orca knows you own it.'
            )}
          </p>
          <CopyFieldRow
            text={t('bots.wecom.setup.pairCommand', 'pair {{code}}', {
              code: face.live.pairingCode
            })}
            label={t('bots.wecom.setup.copyPairing', 'Copy pairing command')}
          />
        </div>
      </BotConnectorNotice>
    ) : face.kind === 'error' || face.kind === 'disconnected' ? (
      <BotConnectorNotice
        actionLabel={setUpAgain}
        disabled={busy}
        onAction={() => setDialog('replace')}
      >
        {face.live?.lastError ??
          t('bots.wecom.card.disconnectedDetail', 'The bot’s long connection is not live.')}
      </BotConnectorNotice>
    ) : null

  return (
    <BotConnectorRowFrame
      icon={null}
      logo={<BotAppBrandLogo app={WECOM} />}
      name={title ?? t('bots.wecom.serviceName', 'WeCom')}
      description={face.description}
      status={face.status}
      checking={view.status === 'loading'}
      defaultOpen={defaultOpen}
      actions={{
        extra: [
          {
            key: 'add-wecom-bot',
            label: t('bots.wecom.card.addBot', 'Add a WeCom bot…'),
            icon: <Plus />,
            onClick: () => setDialog('add')
          }
        ],
        update: connectorDiagnosticsAction(t, setBusy, () =>
          botWecomCalls(bot.hostId).exportDiagnostics({ wecomBotId: link.botId })
        ),
        remove: {
          label: t('bots.wecom.card.removeAction', 'Remove from WeCom…'),
          onSelect: () => void remove(),
          disabled: busy
        }
      }}
      narrowSpans
    >
      {lead ? <div className="mt-2">{lead}</div> : null}
      <BotConnectorSection title={t('bots.connector.howToAsk', 'How to ask')}>
        <div className="mb-3 space-y-1.5 text-xs leading-5 text-muted-foreground">
          <p>
            <BotHowToAsk text={howToAsk} />
          </p>
          <p>
            {isLocal
              ? t('bots.wecom.card.listensLocal', 'Listens while {{host}} is awake.', {
                  host: hostLabel
                })
              : t('bots.wecom.card.listensServer', 'Listens while {{host}} is running.', {
                  host: hostLabel
                })}
          </p>
        </div>
      </BotConnectorSection>
      {/* WeCom has no people search: the paired owner is the row, and pairing adds everyone else. */}
      <WhoCanAskInset owner={t('bots.whoCanAsk.you', 'You')} />
      {dialog !== null ? (
        <Suspense fallback={null}>
          <BotWecomSetupDialog
            bot={bot}
            open
            onOpenChange={(open) => {
              if (!open) {
                setDialog(null)
              }
            }}
            {...(dialog === 'replace' ? { replaceBot: { botId: link.botId } } : {})}
          />
        </Suspense>
      ) : null}
    </BotConnectorRowFrame>
  )
}
