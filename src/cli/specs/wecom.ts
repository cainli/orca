import type { CommandSpec } from '../discovery/command-spec'
import {
  buildChatAppCommandSpecs,
  CHAT_TEXT_FILE_NOTE,
  CHAT_WOKEN_NOTE
} from '../chat-apps/chat-app-spec'

const AS_BOT =
  "Run it from a bot's chat or one of its automation runs; it acts as that bot's own WeCom bot locally on this host."
const PLACE =
  'A place is the paired owner DM from `orca wecom find` (wecom:<botId>:single:<userid>) or a group chat (wecom:<botId>:group:<chatid>). The bot-less group:<chatid> / single:<userid> forms mean the WeCom bot that woke the run, or the only one this agent has. A chat has to have messaged the bot once before it can be posted to.'

export const WECOM_COMMAND_SPECS: CommandSpec[] = buildChatAppCommandSpecs({
  source: 'wecom',
  command: 'wecom',
  verbs: {
    find: {
      summary: 'List the WeCom chats this bot may post to, matching an optional query',
      usage: 'orca wecom find [<query>] [--workspace <ref>] [--json]',
      notes: [
        AS_BOT,
        'Lists the paired owner DMs (wecom:<botId>:single:<userid>). WeCom lets a smart robot post only where someone has messaged it first, so other chats appear by their wecom:<botId>:group:<chatid> id, not here.',
        'Pass --workspace with a ref from `orca bot connectors` (wecom:<botId>) when the bot has more than one WeCom bot.'
      ]
    },
    post: {
      summary: 'Post a message to a WeCom owner DM or group chat as this bot',
      usage:
        'orca wecom post (<place> | wecom:<botId>:group:<chatid> | group:<chatid>) (<text> | --text-file <path|->) [--json]',
      notes: [
        AS_BOT,
        PLACE,
        `A message ref replies to that message. ${CHAT_WOKEN_NOTE}`,
        'Text is Markdown, up to 20480 bytes. WeCom limits a chat to 30 messages a minute and 1000 an hour.',
        CHAT_TEXT_FILE_NOTE
      ]
    }
  }
})
