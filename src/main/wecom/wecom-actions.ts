// LocalChatActions adapter for WeCom: places, capabilities, and phase-1 find/post verbs.
import { botWecomBots, type Bot } from '#shared/bot-types'
import type { ConnectorActionResponse } from '#shared/connector-action-contract'
import type {
  BotConnectorWorkspace,
  LocalChatConnectorState
} from '#shared/bots/connectors/bot-connectors-view'
import {
  USE_REPLY_REFUSAL,
  NoSuchLocalPlaceError,
  abortedLocalAction,
  resolveLocalActionHost,
  type LocalActionContext,
  type LocalChatActionRuntime,
  type LocalChatActions,
  type LocalResultPlace,
  type LocalResultPlaces
} from '../local-connectors/chat-actions'
import { localLinksState } from '../local-connectors/local-links-state'
import { parseWecomConversationExternalId } from './wecom-conversation'
import type { WecomHostService } from './wecom-host-service'
import { wecomConnectorOn } from './wecom-switch'

type WecomActionHost = Pick<WecomHostService, 'listBotStates' | 'postMarkdown'>

function isWecomActionHost(value: unknown): value is WecomActionHost {
  return (
    typeof value === 'object' &&
    value !== null &&
    'listBotStates' in value &&
    typeof value.listBotStates === 'function' &&
    'postMarkdown' in value &&
    typeof value.postMarkdown === 'function'
  )
}

/** Resolves the running WecomHostService (starting it lazily if configured on this host). */
export function resolveWecomHost(runtime: LocalChatActionRuntime): Promise<WecomActionHost | null> {
  return resolveLocalActionHost(
    runtime.parts.bots.wecomHost,
    runtime.parts.bots.wecomHostLifecycle,
    isWecomActionHost
  )
}

const workspaceRefOf = (wecomBotId: string): string => `wecom:${wecomBotId}`

const FIND_NOTE =
  'WeCom lists the paired owner; a chat must have messaged the bot first before it can post there.'

type WecomActionRef = {
  /** The WeCom bot the ref names; null when written without one. */
  wecomBotId: string | null
  kind: 'group' | 'single'
  id: string
}

/** A chat ref as the actions take it: `wecom:<botId>:<kind>:<id>` names the bot, plain `<kind>:<id>` doesn't. */
function parseWecomActionRef(ref: string): WecomActionRef | null {
  const qualified = /^wecom:([^:\s]+):(group|single):(.+)$/.exec(ref)
  if (qualified) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the regex only matches group or single for this capture
    return { wecomBotId: qualified[1], kind: qualified[2] as 'group' | 'single', id: qualified[3] }
  }
  const parsed = parseWecomConversationExternalId(ref)
  return parsed ? { wecomBotId: parsed.botId, kind: parsed.kind, id: parsed.id } : null
}

/** The WeCom bot a bot-less ref means: the conversation that woke the run, else the bot's one link. */
function refBotOf(context: LocalActionContext, wecomBotId: string | null): string | null {
  if (wecomBotId) {
    return wecomBotId
  }
  const waking =
    context.wakingTarget?.key.source === 'wecom'
      ? parseWecomConversationExternalId(context.wakingTarget.key.externalId)
      : null
  const links = botWecomBots(context.bot).map((link) => link.botId)
  return waking?.botId ?? (links.length === 1 ? links[0] : null)
}

/** The one WeCom group a result may go to, by its `wecom:<botId>:group:<chatid>` or `group:<chatid>` ref or bare chat id. */
export async function wecomResultPlace(
  runtime: LocalChatActionRuntime,
  bot: Bot,
  written: string
): Promise<LocalResultPlace> {
  const typed = written.trim()
  const host = await resolveWecomHost(runtime)
  if (!host) {
    throw new Error("WeCom isn't running on this computer. Try again in a moment.")
  }
  const parsed = parseWecomActionRef(typed)
  const chatId = parsed?.kind === 'group' ? parsed.id : /^\d+$/.test(typed) ? typed : null
  if (!chatId) {
    throw new NoSuchLocalPlaceError(
      `Results go to one WeCom group, by its \`wecom:<botId>:group:<chatid>\` or \`group:<chatid>\` ref or chat id, not "${written}".`
    )
  }
  const connected = host.listBotStates(bot.id).filter((state) => state.connected)
  const target = parsed?.wecomBotId
    ? connected.find((state) => state.wecomBotId === parsed.wecomBotId)
    : connected.length === 1
      ? connected[0]
      : undefined
  if (parsed?.wecomBotId && !target) {
    throw new NoSuchLocalPlaceError(`The WeCom bot ${parsed.wecomBotId} is not connected.`)
  }
  if (!target) {
    throw new NoSuchLocalPlaceError(
      'Name the WeCom bot in the ref (`wecom:<botId>:group:<chatid>`) when more than one is connected.'
    )
  }
  return {
    ref: `wecom:${target.wecomBotId}:group:${chatId}`,
    label: `WeCom group ${chatId}`,
    // WeCom's long connection has no member lookup, so the post itself is the membership check.
    hasPerson: async () => true
  }
}

export const wecomChatActions: LocalChatActions = {
  source: 'wecom',

  // The long connection has no group listing; result places stay with the owner DMs users pair.
  async resultPlaces(): Promise<LocalResultPlaces> {
    return { places: [], state: 'complete' }
  },

  async places(bot: Bot): Promise<BotConnectorWorkspace[]> {
    return botWecomBots(bot).map((link) => ({
      source: 'wecom',
      ref: workspaceRefOf(link.botId),
      label: link.botName ?? link.corpName ?? link.botId
    }))
  },

  async capabilities(
    bot: Bot,
    runtime: LocalChatActionRuntime
  ): Promise<LocalChatConnectorState | null> {
    const links = botWecomBots(bot)
    if (links.length === 0) {
      return null
    }
    if (!wecomConnectorOn()) {
      return {
        source: 'wecom',
        tool: 'orca wecom',
        actsAs: 'bot',
        available: false,
        unavailableReason: 'WeCom is turned off for this account.'
      }
    }
    const host = await resolveWecomHost(runtime)
    const states = host ? host.listBotStates(bot.id) : []
    return {
      source: 'wecom',
      tool: 'orca wecom',
      actsAs: 'bot',
      verbs: ['find', 'post'],
      ...localLinksState(
        links.map((link) => {
          const state = states.find((entry) => entry.wecomBotId === link.botId)
          return state?.connected
            ? null
            : {
                dead: true,
                ...(state?.lastError ? { text: `WeCom: ${state.lastError}` } : {})
              }
        }),
        'WeCom connection is starting or offline.',
        [
          'posts stay text-only; replies can carry files and images',
          'post needs the chat to have messaged the bot first'
        ]
      )
    }
  },

  resultPlace: wecomResultPlace,

  async act({ verb, ref, args }, context: LocalActionContext): Promise<ConnectorActionResponse> {
    const aborted = abortedLocalAction(context.signal)
    if (aborted) {
      return aborted
    }
    const host = await resolveWecomHost(context.runtime)
    const abortedAfterHost = abortedLocalAction(context.signal)
    if (abortedAfterHost) {
      return abortedAfterHost
    }
    if (!host) {
      return {
        ok: false,
        refusal: 'not_connected',
        message: 'WeCom is not running on this host. Nothing sent.'
      }
    }
    if (verb === 'find') {
      const matches = host
        .listBotStates(context.bot.id)
        .filter((state) => state.connected && state.ownerUserId)
        .map((state) => ({
          ref: `wecom:${state.wecomBotId}:single:${state.ownerUserId}`,
          label: `${state.ownerUserId} (owner DM via ${state.botName ?? state.wecomBotId})`
        }))
      return {
        ok: true,
        result: {
          matches,
          note: matches.length > 0 ? FIND_NOTE : `No paired owner yet. ${FIND_NOTE}`
        }
      }
    }
    if (verb === 'post') {
      return post(host, context, ref ?? '', args.text?.trim())
    }
    return {
      ok: false,
      refusal: 'unsupported',
      message: `WeCom does not support \`${verb}\`. Nothing sent.`
    }
  }
}

async function post(
  host: WecomActionHost,
  context: LocalActionContext,
  ref: string,
  text: string | undefined
): Promise<ConnectorActionResponse> {
  if (!text) {
    return {
      ok: false,
      refusal: 'invalid_args',
      message: 'Pass message text to post. Nothing sent.'
    }
  }
  const parsed = parseWecomActionRef(ref.trim())
  if (!parsed) {
    return {
      ok: false,
      refusal: 'invalid_args',
      message:
        'Pass a WeCom ref from `find`, like `wecom:<botId>:single:<userid>` or `wecom:<botId>:group:<chatid>`. Nothing sent.'
    }
  }
  // This is the conversation that woke the run; its replies already go there.
  const waking =
    context.wakingTarget?.key.source === 'wecom'
      ? parseWecomConversationExternalId(context.wakingTarget.key.externalId)
      : null
  if (waking && waking.kind === parsed.kind && waking.id === parsed.id) {
    return { ok: false, refusal: 'waking_conversation', message: USE_REPLY_REFUSAL }
  }
  const wecomBotId = refBotOf(context, parsed.wecomBotId)
  if (!wecomBotId) {
    return {
      ok: false,
      refusal: 'invalid_args',
      message:
        'This agent has more than one WeCom bot; pass a `wecom:<botId>:<kind>:<id>` ref naming which. Nothing sent.'
    }
  }
  const connected = host
    .listBotStates(context.bot.id)
    .some((state) => state.wecomBotId === wecomBotId && state.connected)
  if (!connected) {
    return {
      ok: false,
      refusal: 'not_connected',
      message: "This agent's WeCom bot is not connected right now. Nothing sent."
    }
  }
  const sent = await host.postMarkdown(
    wecomBotId,
    `${wecomBotId}:${parsed.kind}:${parsed.id}`,
    text
  )
  if (sent.ok) {
    return { ok: true, result: { posted: ref.trim() } }
  }
  if (sent.error === 'invalid_ref') {
    return {
      ok: false,
      refusal: 'invalid_args',
      message: 'That ref is not a WeCom conversation. Nothing sent.'
    }
  }
  if (sent.error === 'not_connected' || sent.error === 'wecom_offline') {
    return {
      ok: false,
      refusal: 'not_connected',
      message: 'The WeCom connection dropped before the post. Nothing sent.'
    }
  }
  if (sent.error === 'wecom_rate_limited') {
    return {
      ok: false,
      refusal: 'post_refused',
      message:
        'This chat is over its WeCom per-minute budget and the post queue is full; nothing sent. Try again shortly.'
    }
  }
  return {
    ok: false,
    refusal: 'post_refused',
    message: `WeCom refused the post (${sent.error}). It may not have gone out.`
  }
}
