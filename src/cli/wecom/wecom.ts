// `orca wecom`: WeCom registration on the shared chat-app CLI engine (local host delivery).
import { getPresentStringFlag, getRequiredStringFlag } from '../arguments/flags'
import { createChatAppHandlers } from '../chat-apps/chat-app-cli'
import type { CommandHandler } from '../dispatch/dispatch'

export const WECOM_HANDLERS: Record<string, CommandHandler> = createChatAppHandlers({
  source: 'wecom',
  command: 'wecom',
  verbs: ['find', 'post'],
  refOf: (verb, flags, refFlag) =>
    verb === 'find' ? getPresentStringFlag(flags, refFlag) : getRequiredStringFlag(flags, refFlag)
})
