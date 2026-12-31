// Inbound WeCom media: fetch the 5-minute media url, then AES-256-CBC decrypt it with the message aeskey.
import { createDecipheriv } from 'node:crypto'
import { InboundAttachmentError } from '../external-conversations/connector-inbound-attachments'

const DOWNLOAD_TIMEOUT_MS = 30_000

/** PKCS#7 as WeCom pads media; broken padding means a wrong key or a truncated body. */
export function stripPkcs7Padding(padded: Buffer): Buffer | null {
  if (padded.length === 0 || padded.length % 16 !== 0) {
    return null
  }
  const pad = padded.at(-1)!
  if (pad < 1 || pad > 16 || pad > padded.length) {
    return null
  }
  for (let i = padded.length - pad; i < padded.length; i += 1) {
    if (padded[i] !== pad) {
      return null
    }
  }
  return padded.subarray(0, padded.length - pad)
}

/**
 * The aeskey arrives either as 32 raw bytes or base64 of them; try both rather than guess one.
 * IV is the key's first 16 bytes either way (official recipe).
 */
export function wecomMediaKey(aeskey: string): Buffer | null {
  const raw = Buffer.from(aeskey, 'utf8')
  if (raw.byteLength === 32) {
    return raw
  }
  const decoded = Buffer.from(aeskey, 'base64')
  if (decoded.byteLength === 32) {
    return decoded
  }
  return null
}

export function decryptWecomMedia(encrypted: Buffer, aeskey: string): Buffer | null {
  try {
    const key = wecomMediaKey(aeskey)
    if (!key) {
      return null
    }
    const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
    decipher.setAutoPadding(false)
    return stripPkcs7Padding(Buffer.concat([decipher.update(encrypted), decipher.final()]))
  } catch {
    return null
  }
}

export async function downloadWecomMedia(
  url: string,
  aeskey: string,
  opts: { maxBytes?: number; signal?: AbortSignal } = {}
): Promise<Buffer> {
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  const res = await fetch(url, {
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  })
  if (!res.ok) {
    throw new InboundAttachmentError('failed', `wecom media http ${res.status}`)
  }
  const encrypted = Buffer.from(await res.arrayBuffer())
  if (opts.maxBytes !== undefined && encrypted.byteLength > opts.maxBytes) {
    throw new InboundAttachmentError('too_large')
  }
  const plain = decryptWecomMedia(encrypted, aeskey)
  if (!plain) {
    // Key shape and body size are the first suspects when the platform changes its media crypto.
    console.warn(
      `[wecom-media] decrypt failed: aeskeyLen=${aeskey.length} body=${encrypted.byteLength}B`
    )
    throw new InboundAttachmentError('failed', 'wecom media decrypt failed')
  }
  return plain
}
