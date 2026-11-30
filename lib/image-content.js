import { open } from 'node:fs/promises'

const CLAUDE_IMAGE_BYTES = 3_750_000
const MAX_TOOL_IMAGE_BYTES = 8 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const FILE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
}

export async function readImageContent(ctx, block, signal, { toolResult = false } = {}) {
  signal?.throwIfAborted()
  const attachment = block.attachment
  const limit = toolResult ? MAX_TOOL_IMAGE_BYTES : CLAUDE_IMAGE_BYTES
  let mediaType = block.mediaType ?? block.mimeType ?? attachment?.mediaType ?? attachment?.mimeType
  let data = block.data ?? attachment?.data

  if (attachment?.attachmentId) {
    const store = ctx.get?.('attachments') ?? ctx.attachments
    if (!toolResult && typeof store?.readImageRequest === 'function') {
      const version = await store.readImageRequest(attachment, {
        width: attachment.width,
        height: attachment.height,
        maxBytes: limit,
      }, signal)
      mediaType = version.mediaType
      data = version.data
    } else {
      const stored = await store?.readImage?.(attachment, signal)
      mediaType = stored?.ref.mediaType
      data = stored?.data
    }
  } else if (toolResult && data === undefined) {
    // Legacy tool results may provide a file path. User input must use an attachment.
    const path = block.path ?? attachment?.path ?? attachment?.filePath
    if (typeof path !== 'string' || !path) return undefined
    mediaType ??= FILE_TYPES[path.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]]
    const file = await open(path, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > limit) return undefined
      const buffer = Buffer.alloc(info.size + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead !== info.size) return undefined
      data = buffer.subarray(0, bytesRead)
    } finally {
      await file.close()
    }
  }

  signal?.throwIfAborted()
  if (typeof mediaType !== 'string' || !(toolResult ? mediaType.startsWith('image/') : IMAGE_TYPES.has(mediaType))) return undefined
  if (typeof data === 'string') {
    if (data.length > 4 * Math.ceil(limit / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1) return undefined
    if (Buffer.byteLength(data, 'base64') > limit) return undefined
  } else {
    if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > limit) return undefined
    data = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
  }
  return { type: 'image', data, mimeType: mediaType }
}
