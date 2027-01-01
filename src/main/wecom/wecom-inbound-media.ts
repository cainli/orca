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

/** Known image magic prefixes, used to recognize accidentally-plaintext or correctly-decrypted bodies. */
const IMAGE_MAGICS: { bytes: number[]; label: string }[] = [
  { bytes: [0xff, 0xd8, 0xff], label: 'jpeg' },
  { bytes: [0x89, 0x50, 0x4e, 0x47], label: 'png' },
  { bytes: [0x47, 0x49, 0x46, 0x38], label: 'gif' },
  { bytes: [0x52, 0x49, 0x46, 0x46], label: 'riff/webp' },
  { bytes: [0x42, 0x4d], label: 'bmp' }
]

function imageMagic(buf: Buffer): string | null {
  for (const magic of IMAGE_MAGICS) {
    if (magic.bytes.every((byte, i) => buf[i] === byte)) {
      return magic.label
    }
  }
  return null
}

function hexSample(buf: Buffer, headBytes: number, tailBytes: number): string {
  const head = buf.subarray(0, headBytes).toString('hex')
  const tail = tailBytes > 0 ? buf.subarray(buf.byteLength - tailBytes).toString('hex') : ''
  return tail ? `${head}..${tail}` : head
}

/**
 * Failure-path forensics for bodies the official recipe cannot decrypt (seen with large media).
 * Distinguishes: truncated download (misaligned body), plaintext passthrough (raw image magic),
 * same recipe at least at the head (head block decrypts to an image magic), and per-chunk
 * encryption (last 16B alone forms a valid PKCS#7 block). Logs samples for offline analysis.
 */
function describeWecomCipherFailure(encrypted: Buffer, aeskey: string): void {
  const size = encrypted.byteLength
  console.warn(`[wecom-media] probe: body=${size}B aligned=${size % 16 === 0}`)
  console.warn(
    `[wecom-media] probe: rawHeadMagic=${imageMagic(encrypted) ?? 'none'} head64B=${hexSample(encrypted, 64, 0)}`
  )
  console.warn(`[wecom-media] probe: tail32B=${hexSample(encrypted.subarray(size - 32), 0, 32)}`)
  const key = wecomMediaKey(aeskey)
  if (!key || size < 16) {
    return
  }
  try {
    // Decrypt just the first 64KB (16-aligned) without final(): tests the head under the official recipe.
    const headBlocks = Buffer.from(
      encrypted.subarray(0, Math.min(size, 65_536) - (Math.min(size, 65_536) % 16))
    )
    const headPlain = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
      .setAutoPadding(false)
      .update(headBlocks)
    console.warn(`[wecom-media] probe: headDecryptMagic=${imageMagic(headPlain) ?? 'none'}`)
  } catch {
    console.warn('[wecom-media] probe: headDecrypt=error')
  }
  try {
    // Treat the last 16B as a standalone padded final block: valid padding hints per-chunk encryption.
    const tailPlain = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
      .setAutoPadding(false)
      .update(encrypted.subarray(size - 16))
    const pad = tailPlain.at(-1)!
    const tailValid = pad >= 1 && pad <= 16 && tailPlain.subarray(16 - pad).every((b) => b === pad)
    console.warn(
      `[wecom-media] probe: tailBlockPkcs7=${tailValid ? 'valid' : 'invalid'} padByte=${pad}`
    )
  } catch {
    console.warn('[wecom-media] probe: tailBlock=error')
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
    describeWecomCipherFailure(encrypted, aeskey)
    throw new InboundAttachmentError('failed', 'wecom media decrypt failed')
  }
  return plain
}
