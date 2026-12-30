import { useState } from 'react'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { ConfirmationDialogProvider } from '../../dismiss/confirmation/confirmation-dialog'
import { PortalContainerContext } from '../../ui/portal-container-context'
import { base } from '../connectors/bot-connectors-host-fixture'
import { BotWecomSetupDialog } from './BotWecomSetupDialog'

const BOT = { ...base, id: 'bot-scout', name: "Maya's agent" }
const noop = () => {}

function Stage({ height = 560 }: { height?: number }): React.JSX.Element {
  const [box, setBox] = useState<HTMLElement | null>(null)
  return (
    <div
      ref={setBox}
      className="relative translate-x-0 bg-background"
      style={{ width: 560, height }}
    >
      {box ? (
        <PortalContainerContext.Provider value={box}>
          <ConfirmationDialogProvider>
            <BotWecomSetupDialog bot={BOT} open onOpenChange={noop} />
          </ConfirmationDialogProvider>
        </PortalContainerContext.Provider>
      ) : null}
    </div>
  )
}

export const connect = defineFixture({
  width: 560,
  render: () => <Stage />
})
