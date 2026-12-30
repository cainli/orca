// WeCom is on by default, connected or not. Orca Cloud can still turn it off for an account
// by sending the flag as false, so the connector can be switched off without a release.
import { ORCA_CLOUD_WECOM_CONNECTOR_FLAG } from '#shared/orca-profiles/orca-cloud-capabilities'
import {
  isActiveCloudFlagOff,
  onTeamCapabilitiesInvalidated
} from '../orca-profiles/cloud-auth/active-team-capabilities'

export function wecomConnectorOn(): boolean {
  return !isActiveCloudFlagOff(ORCA_CLOUD_WECOM_CONNECTOR_FLAG)
}

export function onWecomConnectorSwitched(listener: (on: boolean) => void): () => void {
  let on = wecomConnectorOn()
  return onTeamCapabilitiesInvalidated(() => {
    const next = wecomConnectorOn()
    if (next !== on) {
      on = next
      listener(on)
    }
  })
}
