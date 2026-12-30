// A host's WeCom setup (`bots.wecom.*`), run on that host through the shared connector call.
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { connectorHostCall as call } from './bot-connector-host-calls'

export function botWecomCalls(hostId: ExecutionHostId) {
  return {
    state: () => call(hostId, 'bots.wecom.state'),
    connect: (args: {
      botId: string
      wecomBotId: string
      secret: string
      botName?: string
      corpName?: string
      replaceWecomBotId?: string
    }) => call(hostId, 'bots.wecom.connect', args),
    disconnect: (args: { botId: string; wecomBotId: string }) =>
      call(hostId, 'bots.wecom.disconnect', args),
    exportDiagnostics: (args: { wecomBotId: string }) =>
      call(hostId, 'bots.wecom.exportDiagnostics', args)
  }
}
