// WeCom smart-bot long-connection contract: manual setup only (no QR, no region), secrets never here.
export const BOT_WECOM_OFF = 'wecom_off'

export type ConnectorWecomResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; detail?: string }

export type ConnectorWecomBotStatus = {
  /** The platform bot id the connection subscribes with. */
  wecomBotId: string
  botId: string
  botName?: string
  corpName?: string
  /** The paired owner's WeCom userid; absent until they run the pair command in a DM. */
  ownerUserId?: string
  connected: boolean
  connectedAt?: string
  lastError?: string
  pairingCode?: string
  updatedAt?: string
}

export type ConnectorWecomState = {
  bots: ConnectorWecomBotStatus[]
}

export type ConnectorWecomConnectResult =
  | { status: 'connected'; bot: ConnectorWecomBotStatus }
  | { status: 'pairing_needed'; bot: ConnectorWecomBotStatus; pairingCode: string }
  | { status: 'auth_error'; error: string }
  | { status: 'unreachable'; error?: string }

export type ConnectorWecomDiagnosticsResult = { json: string }
