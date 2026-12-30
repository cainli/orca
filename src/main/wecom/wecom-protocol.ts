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
    event: z.object({
      eventtype: z.enum([
        'enter_chat',
        'template_card_event',
        'feedback_event',
        'disconnected_event'
      ])
    })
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

export function newReqId(): string {
  return randomUUID()
}
