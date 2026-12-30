// @protected-copy: drawn inside the security-surface setup dialog
import React, { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { WecomIcon } from '@/components/icons/WecomIcon'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useTranslate } from '@/i18n/use-translate'
import { refreshBotHost } from '@/lib/bot-catalog'
import { botWecomCalls } from '@/lib/bot-wecom-calls'
import { refreshBotWecom } from '@/lib/bot-wecom-state'
import { useBotComputerLabel, useBotHostLabel } from '../hosts/use-bot-host-label'
import { BotHowToAsk, HOW_TO_ASK_ESCAPED } from '../connectors/BotHowToAsk'
import { CopyFieldRow } from '../lark/BotLarkSetupSteps'
import { ConnectorSetupHeader, connectorSetupFor } from '../connectors/connector-connect-parts'
import { ConnectorSetupDialog, useSetupStepAside } from '../connectors/connector-setup-surface'
import { useSubmitAttempt, useFieldError } from '@/components/ui/field-error'
import { BOT_WECOM_OFF } from '#shared/connector-bot-wecom-contract'
import type { Bot, BotWecomLink } from '#shared/bot-types'

const WECOM = { id: 'wecom', Icon: WecomIcon } as const

async function withBusy(setBusy: (busy: boolean) => void, fn: () => Promise<void>): Promise<void> {
  setBusy(true)
  try {
    await fn()
  } finally {
    setBusy(false)
  }
}

export function BotWecomSetupDialog(p: {
  bot: Bot
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Rotate an existing link's secret in place; its Bot ID is fixed. */
  replaceBot?: Pick<BotWecomLink, 'botId'>
}): React.JSX.Element {
  const { bot, open, onOpenChange, replaceBot } = p
  const t = useTranslate()
  const aside = useSetupStepAside()
  const hostName = useBotHostLabel(bot.hostId)
  const hostLabel = useBotComputerLabel(bot.hostId) ?? t('bots.host.thisComputer', 'this computer')
  const isReplace = Boolean(replaceBot)
  const [fields, setFields] = useState({ wecomBotId: replaceBot?.botId ?? '', secret: '' })
  const [meta, setMeta] = useState({ botName: '', corpName: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pairingCode, setPairingCode] = useState<string | null>(null)
  const [attempted, setAttempted] = useSubmitAttempt()
  const idError = useFieldError(attempted && !fields.wecomBotId.trim())
  const secretError = useFieldError(attempted && !fields.secret.trim())
  const close = () => {
    setError(null)
    setPairingCode(null)
    setAttempted(false)
    onOpenChange(false)
  }
  const refresh = (): void => {
    void refreshBotHost(bot.hostId)
    void refreshBotWecom(bot.hostId)
  }
  const errorText = (code: string): string =>
    code === 'wecom_bot_already_linked'
      ? t(
          'bots.wecom.setup.alreadyLinked',
          'Another agent on this host is already linked to this WeCom bot.'
        )
      : code === BOT_WECOM_OFF
        ? t('bots.wecom.setup.off', 'WeCom is turned off in Orca’s connector settings.')
        : t(
            'bots.wecom.setup.failed',
            'Could not connect to WeCom. Check the Bot ID and Secret, then try again.'
          )
  const connect = (): void => {
    void withBusy(setBusy, async () => {
      const wecomBotId = replaceBot?.botId ?? fields.wecomBotId.trim()
      const res = await botWecomCalls(bot.hostId).connect({
        botId: bot.id,
        wecomBotId,
        secret: fields.secret.trim(),
        ...(replaceBot ? { replaceWecomBotId: replaceBot.botId } : {}),
        ...(meta.botName.trim() ? { botName: meta.botName.trim() } : {}),
        ...(meta.corpName.trim() ? { corpName: meta.corpName.trim() } : {})
      })
      if (!res.ok) {
        setError(errorText(res.error))
        return
      }
      const v = res.value
      if (v.status === 'auth_error') {
        setError(
          v.error ??
            t('bots.wecom.setup.rejected', 'WeCom rejected the credentials. Check and try again.')
        )
        return
      }
      if (v.status === 'unreachable') {
        setError(
          t(
            'bots.wecom.setup.unreachable',
            'WeCom’s long connection didn’t answer. Check the network, then try again.'
          )
        )
        return
      }
      refresh()
      if (v.status === 'pairing_needed') {
        setPairingCode(v.pairingCode)
        return
      }
      close()
    })
  }
  const title = pairingCode
    ? t('bots.wecom.setup.pairingTitle', 'Almost done — pair the owner')
    : isReplace
      ? t('bots.wecom.setup.updateTitle', 'Update WeCom credentials')
      : t('bots.wecom.setup.connectTitle', 'Connect {{name}} to WeCom', { name: bot.name })
  return (
    <ConnectorSetupDialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      aside={aside}
      connector={WECOM}
      service={t('bots.wecom.serviceName', 'WeCom')}
      botName={bot.name}
      waiting={false}
    >
      <ConnectorSetupHeader
        connector={WECOM}
        title={title}
        intro={pairingCode ? '' : connectorSetupFor(bot, hostName)}
        done={Boolean(pairingCode)}
      />
      {pairingCode ? (
        <div className="space-y-3">
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {t(
              'bots.wecom.setup.pairingPrompt',
              'In WeCom, send this command in a direct message to the bot so Orca knows you own it. The bot replies to you alone until then.'
            )}
          </p>
          <CopyFieldRow
            text={t('bots.wecom.setup.pairCommand', 'pair {{code}}', { code: pairingCode })}
            label={t('bots.wecom.setup.copyPairing', 'Copy pairing command')}
          />
        </div>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            setAttempted(true)
            setError(null)
            if (!busy && fields.wecomBotId.trim() && fields.secret.trim()) {
              connect()
            }
          }}
        >
          <ol className="list-decimal space-y-2.5 pl-4 text-[13px] leading-relaxed text-muted-foreground">
            <li>
              <BotHowToAsk
                text={t(
                  'bots.wecom.setup.step1',
                  'In the WeCom admin console, create a smart robot with the API mode set to “long connection”, then copy its <strong>Bot ID</strong> and <strong>Secret</strong>.',
                  HOW_TO_ASK_ESCAPED
                )}
              />
            </li>
            <li className="space-y-1.5">
              <BotHowToAsk
                text={t(
                  'bots.wecom.setup.step2',
                  'Paste them below, then click Connect.',
                  HOW_TO_ASK_ESCAPED
                )}
              />
              <div className={isReplace ? 'space-y-2.5' : 'grid grid-cols-2 gap-2.5'}>
                <div className="space-y-1">
                  <Label htmlFor="wecom-bot-id">{t('bots.wecom.setup.botId', 'Bot ID')}</Label>
                  <Input
                    id="wecom-bot-id"
                    value={fields.wecomBotId}
                    readOnly={isReplace}
                    disabled={isReplace}
                    {...idError.props}
                    onChange={(e) => setFields((f) => ({ ...f, wecomBotId: e.target.value }))}
                    placeholder={t('bots.wecom.setup.botIdPlaceholder', 'WeCom bot id')}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  {idError.hint}
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wecom-secret">{t('bots.wecom.setup.secret', 'Secret')}</Label>
                  <Input
                    id="wecom-secret"
                    type="password"
                    autoFocus={isReplace}
                    {...secretError.props}
                    value={fields.secret}
                    onChange={(e) => setFields((f) => ({ ...f, secret: e.target.value }))}
                    placeholder={t('bots.wecom.setup.secretPlaceholder', 'Paste Secret')}
                    autoComplete="off"
                  />
                  {secretError.hint}
                </div>
              </div>
            </li>
          </ol>
          {!isReplace ? (
            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <Label htmlFor="wecom-bot-name">
                  {t('bots.wecom.setup.botName', 'Bot name')}{' '}
                  <span className="text-muted-foreground">
                    ({t('bots.wecom.setup.optional', 'optional')})
                  </span>
                </Label>
                <Input
                  id="wecom-bot-name"
                  value={meta.botName}
                  onChange={(e) => setMeta((m) => ({ ...m, botName: e.target.value }))}
                  placeholder={t('bots.wecom.setup.botNamePlaceholder', 'How the bot is named')}
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="wecom-corp-name">
                  {t('bots.wecom.setup.corpName', 'Company name')}{' '}
                  <span className="text-muted-foreground">
                    ({t('bots.wecom.setup.optional', 'optional')})
                  </span>
                </Label>
                <Input
                  id="wecom-corp-name"
                  value={meta.corpName}
                  onChange={(e) => setMeta((m) => ({ ...m, corpName: e.target.value }))}
                  placeholder={t('bots.wecom.setup.corpNamePlaceholder', 'Your WeCom company')}
                  autoComplete="off"
                />
              </div>
            </div>
          ) : null}
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(
              'bots.wecom.setup.storageNote',
              'Stored on {{host}}. Never sent to Orca Cloud. Only one computer may hold a bot’s long connection at a time.',
              { host: hostLabel }
            )}
          </p>
          {error ? (
            <p role="alert" className="text-xs leading-relaxed text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              {isReplace
                ? t('bots.wecom.setup.saveAndReconnect', 'Save & reconnect')
                : t('bots.wecom.setup.connect', 'Connect')}
            </Button>
          </DialogFooter>
        </form>
      )}
      {pairingCode ? (
        <DialogFooter>
          <Button onClick={close}>{t('bots.discord.setup.done', 'Done')}</Button>
        </DialogFooter>
      ) : null}
    </ConnectorSetupDialog>
  )
}
