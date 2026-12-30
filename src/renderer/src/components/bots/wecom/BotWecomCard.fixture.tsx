import { refreshBotWecom } from '@/lib/bot-wecom-state'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { ConfirmationDialogProvider } from '../../dismiss/confirmation/confirmation-dialog'
import { base } from '../connectors/bot-connectors-host-fixture'
import { BotWecomCard } from './BotWecomCard'

const LINK = {
  botId: 'wecom_bot_scout',
  botName: 'Scout',
  corpName: 'Northstar Labs',
  updatedAt: '2026-12-30T09:00:00.000Z',
  connectedAt: '2026-12-30T09:00:00.000Z'
}

const INVENTED_BOT = {
  ...base,
  id: 'bot-scout',
  name: 'Scout',
  wecomBots: [LINK],
  members: [
    { id: 'zhang_wei', name: 'Zhang Wei', source: 'wecom' as const, workspaceId: LINK.botId }
  ]
}

function makeSetup(live: Record<string, unknown>) {
  return () => {
    const orig = window.api.runtime.call
    window.api.runtime.call = (req: { method: string; params?: unknown }) => {
      if (req.method === 'bots.wecom.state') {
        return Promise.resolve({
          id: 'fixture',
          ok: true,
          _meta: { runtimeId: 'fixture' },
          result: {
            ok: true,
            value: {
              bots: [
                {
                  wecomBotId: LINK.botId,
                  botId: INVENTED_BOT.id,
                  botName: LINK.botName,
                  corpName: LINK.corpName,
                  connected: true,
                  connectedAt: LINK.connectedAt,
                  ...live
                }
              ]
            }
          }
        })
      }
      return orig(req)
    }
    void refreshBotWecom('local')
  }
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <ConfirmationDialogProvider>
      <div className="bg-background p-4">{children}</div>
    </ConfirmationDialogProvider>
  )
}

export const connected = defineFixture({
  width: 440,
  setup: makeSetup({ ownerUserId: 'zhang_wei' }),
  render: () => (
    <Frame>
      <BotWecomCard bot={INVENTED_BOT} link={LINK} defaultOpen />
    </Frame>
  )
})

export const pairingNeeded = defineFixture({
  width: 440,
  setup: makeSetup({ ownerUserId: undefined, connected: true, pairingCode: '493051' }),
  render: () => (
    <Frame>
      <BotWecomCard bot={INVENTED_BOT} link={LINK} defaultOpen />
    </Frame>
  )
})

export const linkError = defineFixture({
  width: 440,
  setup: makeSetup({
    ownerUserId: 'zhang_wei',
    connected: false,
    lastError: 'WeCom rejected the saved credentials.'
  }),
  render: () => (
    <Frame>
      <BotWecomCard bot={INVENTED_BOT} link={LINK} defaultOpen />
    </Frame>
  )
})
