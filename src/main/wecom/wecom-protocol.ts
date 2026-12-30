// WeCom smart-bot long-connection wire protocol (wss://openws.work.weixin.qq.com).
import { randomUUID } from 'node:crypto'
import * as z from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'

export const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
export const WECOM_PING_INTERVAL_MS = 30_000
export const WECOM_RESPOND_WINDOW_MS = 5_000 // welcome / card-update replies must beat this

export const WecomHeadersSchema = lazyZodSchema(() => z.object({ req_id: z.string().min(1) }))
export type WecomHeaders = z.infer<typeof WecomHeadersSchema>

const WecomOkSchema = lazyZodSchema(() =>
  z.object({
    headers: WecomHeadersSchema,
    errcode: z.number(),
    errmsg: z.string().optional()
  })
)

export const WecomTextSchema = lazyZodSchema(() => z.object({ content: z.string() }))
const WecomMediaRefSchema = lazyZodSchema(() =>
  z.object({
    url: z.string(),
    aeskey: z.string().optional(),
    // Sent by the platform for files; when absent the attachment falls back to a generic name.
    filename: z.string().optional(),
    filesize: z.number().optional()
  })
)

/** A downloadable inbound medium: image/file/video bodies each carry one; voice rides its transcript. */
export type WecomInboundMediaRef = {
  kind: 'image' | 'file' | 'video'
  url: string
  aeskey?: string
  name?: string
  sizeBytes?: number
}

/** image/file/video bodies that carry a downloadable ref; mixed stays unparsed and refused. */
export function wecomMediaRefsOf(body: WecomMsgCallbackBody): WecomInboundMediaRef[] {
  const refs: WecomInboundMediaRef[] = []
  for (const [kind, ref] of [
    ['image', body.image],
    ['file', body.file],
    ['video', body.video]
  ] as const) {
    if (ref?.url) {
      refs.push({
        kind,
        url: ref.url,
        ...(ref.aeskey ? { aeskey: ref.aeskey } : {}),
        ...(ref.filename ? { name: ref.filename } : {}),
        ...(ref.filesize !== undefined ? { sizeBytes: ref.filesize } : {})
      })
    }
  }
  return refs
}

export const WecomMsgCallbackBodySchema = lazyZodSchema(() =>
  z.object({
    msgid: z.string().min(1),
    aibotid: z.string().min(1),
    chatid: z.string().optional(),
    chattype: z.enum(['single', 'group']),
    from: z.object({ userid: z.string().min(1) }),
    msgtype: z.string(),
    text: WecomTextSchema.optional(),
    image: WecomMediaRefSchema.optional(),
    file: WecomMediaRefSchema.optional(),
    video: WecomMediaRefSchema.optional(),
    voice: z.object({ content: z.string().optional() }).optional(),
    mixed: z.unknown().optional()
  })
)
export type WecomMsgCallbackBody = z.infer<typeof WecomMsgCallbackBodySchema>

export const WecomEventCallbackBodySchema = lazyZodSchema(() =>
  z.object({
    msgid: z.string().min(1),
    aibotid: z.string().min(1),
    chatid: z.string().optional(),
    chattype: z.enum(['single', 'group']).optional(),
    from: z.object({ userid: z.string().min(1) }).optional(),
    msgtype: z.literal('event'),
    event: z
      .object({
        eventtype: z.enum([
          'enter_chat',
          'template_card_event',
          'feedback_event',
          'disconnected_event'
        ])
      })
      // A template_card_event's button payload rides unknown fields; kept whole until the device
      // test pins the field names (TODO Task 8: tighten to a schema).
      .passthrough()
  })
)
export type WecomEventCallbackBody = z.infer<typeof WecomEventCallbackBodySchema>

const WecomCallbackSchema = lazyZodSchema(() =>
  z.discriminatedUnion('cmd', [
    z.object({
      cmd: z.literal('aibot_msg_callback'),
      headers: WecomHeadersSchema,
      body: WecomMsgCallbackBodySchema
    }),
    z.object({
      cmd: z.literal('aibot_event_callback'),
      headers: WecomHeadersSchema,
      body: WecomEventCallbackBodySchema
    })
  ])
)

/** One inbound WS frame: a callback, or an ack (subscribe/ping/respond); acks carry no cmd field.
 *  Upload init/finish acks answer in `body` (`upload_id` / `media_id`), so it is kept, not stripped. */
export const WecomInboundSchema = lazyZodSchema(() =>
  z.union([
    WecomCallbackSchema,
    WecomOkSchema.extend({ cmd: z.string().optional(), body: z.unknown().optional() })
  ])
)
export type WecomInbound = z.infer<typeof WecomInboundSchema>

/** All outbound frames share this envelope; body is pre-serialized JSON per cmd. */
export type WecomOutbound = {
  cmd:
    | 'aibot_subscribe'
    | 'ping'
    | 'aibot_respond_msg'
    | 'aibot_respond_welcome_msg'
    | 'aibot_respond_update_msg'
    | 'aibot_send_msg'
    | 'aibot_upload_media_init'
    | 'aibot_upload_media_chunk'
    | 'aibot_upload_media_finish'
  headers: WecomHeaders
  body?: unknown
}

export function parseWecomInbound(raw: string): WecomInbound | null {
  try {
    return WecomInboundSchema.parse(JSON.parse(raw))
  } catch {
    return null
  }
}

export function wecomFrame(out: Omit<WecomOutbound, 'headers'> & { reqId: string }): string {
  return JSON.stringify({ cmd: out.cmd, headers: { req_id: out.reqId }, body: out.body })
}

/** A streamed reply preview: frames carrying one `stream.id` update that message in place, and the
 *  `finish` frame ends it (within 10 minutes of the first). */
export function wecomStreamBody(
  streamId: string,
  content: string,
  finish: boolean
): { msgtype: 'stream'; stream: { id: string; finish: boolean; content: string } } {
  return { msgtype: 'stream', stream: { id: streamId, finish, content } }
}

// Template card button styles the platform takes; the primary one reads as the recommended answer.
export type WecomCardButtonStyle = 'primary' | 'default'

export type WecomTemplateCardButton = {
  text: string
  key: string
  style?: WecomCardButtonStyle
}

/** A button_interaction card: one question, its buttons, and the task_id that names it on the
 *  click's way back (`template_card_event`). */
export function wecomTemplateCardBody(input: {
  taskId: string
  mainTitle: string
  subTitle?: string
  buttons: readonly WecomTemplateCardButton[]
}): {
  msgtype: 'template_card'
  template_card: {
    card_type: 'button_interaction'
    main_title: string
    sub_title_text?: string
    button_list: { text: string; key: string; style: WecomCardButtonStyle }[]
    task_id: string
  }
} {
  return {
    msgtype: 'template_card',
    template_card: {
      card_type: 'button_interaction',
      main_title: input.mainTitle,
      ...(input.subTitle ? { sub_title_text: input.subTitle } : {}),
      button_list: input.buttons.map((button) => ({
        text: button.text,
        key: button.key,
        style: button.style ?? 'default'
      })),
      task_id: input.taskId
    }
  }
}

/** The card-update frame: retires a shown card's buttons within its 5s window. */
export function wecomTemplateCardUpdateBody(input: {
  mainTitle: string
  subTitle?: string
  taskId: string
}): {
  msgtype: 'template_card'
  response_type: 'update_template_card'
  template_card: {
    card_type: 'button_interaction'
    main_title: string
    sub_title_text?: string
    button_list: never[]
    task_id: string
  }
} {
  return {
    msgtype: 'template_card',
    response_type: 'update_template_card',
    template_card: {
      card_type: 'button_interaction',
      main_title: input.mainTitle,
      ...(input.subTitle ? { sub_title_text: input.subTitle } : {}),
      button_list: [],
      task_id: input.taskId
    }
  }
}

/** The clicked card's coordinates, read tolerantly: the exact event fields are pinned on the
 *  device (TODO Task 8). Looks through a `card` wrapper if the platform nests one. */
export function wecomCardActionOf(event: WecomEventCallbackBody): {
  taskId: string | null
  buttonKey: string | null
} {
  if (event.event.eventtype !== 'template_card_event') {
    return { taskId: null, buttonKey: null }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: card body is passthrough until the device test pins its fields
  const payload = event.event as Record<string, unknown>
  const sources: Record<string, unknown>[] = []
  for (const key of ['card', 'action', 'template_card', 'button_selection']) {
    const nested = payload[key]
    if (nested && typeof nested === 'object') {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrowed to a non-null object by the typeof check above
      sources.push(nested as Record<string, unknown>)
    }
  }
  sources.push(payload)
  const read = (...names: string[]): string | null => {
    for (const source of sources) {
      for (const name of names) {
        const value = source[name]
        if (typeof value === 'string' && value.length > 0) {
          return value
        }
      }
    }
    return null
  }
  return {
    taskId: read('task_id', 'taskId'),
    buttonKey: read('button_key', 'buttonKey', 'key', 'selected_key', 'selectedKey')
  }
}

export function newReqId(): string {
  return randomUUID()
}
