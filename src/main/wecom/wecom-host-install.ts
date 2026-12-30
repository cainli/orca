// Lazy host installer for WeCom: loads zero service/WS modules and opens zero files until a WeCom bot is configured or setup starts.
import { botWecomBots } from '#shared/bot-types'
import {
  installLocalConnectorHost,
  type InstalledLocalConnectorHost
} from '../connector-cloud/local-connector-host-lifecycle'
import {
  createLazyLocalChatActions,
  registerLocalChatActions
} from '../local-connectors/chat-actions'
import { defaultWecomCredentialStorePath } from './wecom-credential-store'
import type { WecomHostService, WecomHostServiceDeps } from './wecom-host-service'
export type { WecomHostService } from './wecom-host-service'
import { onWecomConnectorSwitched, wecomConnectorOn } from './wecom-switch'

export type InstallWecomHostOptions = {
  deps: WecomHostServiceDeps
  onInstance: (service: WecomHostService | null) => void
  isEnabled?: () => boolean
  loadService?: () => Promise<{
    WecomHostService: new (deps: WecomHostServiceDeps) => WecomHostService
  }>
}

export type InstalledWecomHost = InstalledLocalConnectorHost<WecomHostService>

export function installWecomHost(options: InstallWecomHostOptions): InstalledWecomHost {
  const isEnabled = options.isEnabled ?? options.deps.isEnabled ?? wecomConnectorOn
  const load = options.loadService ?? (() => import('./wecom-host-service'))
  const credentialFilePath = () =>
    options.deps.credentialStore?.path ?? defaultWecomCredentialStorePath(options.deps.userDataPath)

  const unregisterActions = registerLocalChatActions(
    createLazyLocalChatActions(
      'wecom',
      (bot) => botWecomBots(bot).length > 0,
      () => import('./wecom-actions').then((m) => m.wecomChatActions)
    )
  )
  const installed = installLocalConnectorHost({
    tag: 'wecom',
    isEnabled,
    hasConfiguredRecords: () => options.deps.getBots().some((b) => botWecomBots(b).length > 0),
    credentialFilePath,
    createService: async () => {
      const { WecomHostService: ServiceCtor } = await load()
      return new ServiceCtor({ ...options.deps, isEnabled })
    },
    onInstance: options.onInstance,
    onStateChanged: options.deps.onStateChanged,
    // The off switch: the socket closes when it flips off and comes back when it flips on.
    watchEnabled: onWecomConnectorSwitched
  })
  return {
    ...installed,
    stop: () => {
      unregisterActions()
      installed.stop()
    }
  }
}
