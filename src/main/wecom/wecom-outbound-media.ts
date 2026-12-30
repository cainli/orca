// Outbound WeCom media: chunked upload (init -> base64 chunks -> finish) that yields a media_id.
import type { WecomAck } from './wecom-ws-manager'
import type { WecomOutbound } from './wecom-protocol'

export type WecomMediaType = 'image' | 'voice' | 'video' | 'file'

export type WecomMediaSend = (
  cmd: WecomOutbound['cmd'],
  body?: unknown,
  timeoutMs?: number
) => Promise<WecomAck | null>

/** 512 KB of raw bytes per chunk — the cap is on the pre-base64 payload, not the wire form. */
const CHUNK_BYTES = 512 * 1024
const MAX_CHUNKS = 100
// A chunk round trip carries up to ~700 KB over the socket; the default ack budget is too tight.
const UPLOAD_ACK_TIMEOUT_MS = 30_000

export class WecomUploadError extends Error {
  constructor(
    readonly phase: 'init' | 'chunk' | 'finish',
    message: string
  ) {
    super(`wecom upload ${phase} failed: ${message}`)
    this.name = 'WecomUploadError'
  }
}

/** Chunk count the upload doc implies: ceil(size / 512KB), at least one for a non-empty buffer. */
export const wecomUploadChunkCount = (byteLength: number): number =>
  Math.max(1, Math.ceil(byteLength / CHUNK_BYTES))

function expectAck(ack: WecomAck | null, phase: 'init' | 'chunk' | 'finish'): WecomAck {
  if (!ack) {
    throw new WecomUploadError(phase, 'offline or timed out')
  }
  if (ack.errcode !== 0) {
    throw new WecomUploadError(phase, `${ack.errcode}: ${ack.errmsg ?? ''}`)
  }
  return ack
}

function ackField(
  ack: WecomAck,
  phase: 'init' | 'chunk' | 'finish',
  field: 'upload_id' | 'media_id'
): string {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: ack body is untyped wire data; the value read below is string-checked
  const value = (ack.data as Record<string, unknown> | undefined)?.[field]
  if (typeof value !== 'string' || !value) {
    throw new WecomUploadError(phase, `ack carries no ${field}`)
  }
  return value
}

/** Uploads one file and returns its media_id; the caller retries the whole upload on failure. */
export async function uploadWecomMedia(
  send: WecomMediaSend,
  input: { buffer: Buffer; filename: string; type: WecomMediaType }
): Promise<string> {
  if (input.buffer.byteLength === 0) {
    throw new WecomUploadError('init', 'empty media')
  }
  const totalChunks = wecomUploadChunkCount(input.buffer.byteLength)
  if (totalChunks > MAX_CHUNKS) {
    throw new WecomUploadError('init', `${totalChunks} chunks over the ${MAX_CHUNKS} cap`)
  }
  const uploadId = ackField(
    expectAck(
      await send(
        'aibot_upload_media_init',
        {
          type: input.type,
          filename: input.filename,
          total_size: input.buffer.byteLength,
          total_chunks: totalChunks
        },
        UPLOAD_ACK_TIMEOUT_MS
      ),
      'init'
    ),
    'init',
    'upload_id'
  )
  // Frames ride one ordered socket, so chunks go out back-to-back with no pacing.
  for (let index = 0; index < totalChunks; index += 1) {
    const chunk = input.buffer.subarray(
      index * CHUNK_BYTES,
      Math.min((index + 1) * CHUNK_BYTES, input.buffer.byteLength)
    )
    expectAck(
      await send(
        'aibot_upload_media_chunk',
        { upload_id: uploadId, chunk_index: index, base64_data: chunk.toString('base64') },
        UPLOAD_ACK_TIMEOUT_MS
      ),
      'chunk'
    )
  }
  return ackField(
    expectAck(
      await send('aibot_upload_media_finish', { upload_id: uploadId }, UPLOAD_ACK_TIMEOUT_MS),
      'finish'
    ),
    'finish',
    'media_id'
  )
}
