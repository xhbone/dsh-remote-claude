import { readImageContent } from './image-content.js'
import { contentBlocksToText, transcriptToText } from './util.js'

const MAX_IMAGE_DATA = 24_000_000
const MAX_TRANSCRIPT_CHARS = 60_000
const REPLAY_HEADING = 'The DSH conversation up to this turn is reproduced below. Continue from the latest user request.'

function retainedImage(block) {
  return block?.type === 'image' && block.offloaded !== true
}

function textBlock(text) {
  return { type: 'text', text }
}

async function imageBlock(ctx, block, signal) {
  try {
    const image = await readImageContent(ctx, block, signal)
    if (image) return { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } }
  } catch {
    signal?.throwIfAborted()
  }
  signal?.throwIfAborted()
  const name = String(block.attachment?.name ?? '图片附件').slice(0, 160)
  throw new Error(`无法发送图片「${name}」。请重新上传 PNG、JPEG、WebP 或 GIF，或缩小图片后再试。`)
}

export async function claudeUserPrompt(ctx, message, signal) {
  const content = message?.content
  if (!Array.isArray(content) || !content.some(retainedImage)) return contentBlocksToText(content)
  const blocks = []
  let bytes = 0
  for (const block of content) {
    if (retainedImage(block)) {
      const image = await imageBlock(ctx, block, signal)
      bytes += image.source.data.length
      if (bytes > MAX_IMAGE_DATA) throw new Error('本条消息的图片总大小超过 Claude 的传输预算，请减少图片数量后再试。')
      blocks.push(image)
    } else {
      const text = contentBlocksToText([block])
      if (text) blocks.push(textBlock(text))
    }
  }
  return blocks
}

export async function claudeReplayPrompt(ctx, messages, latestIndex, latest, signal) {
  const prior = messages.slice(0, latestIndex)
  if (typeof latest === 'string' && !prior.some(message => message?.role === 'user'
    && Array.isArray(message.content) && message.content.some(retainedImage))) {
    const transcript = transcriptToText(messages)
    return transcript ? `${REPLAY_HEADING}\n\n${transcript}` : latest
  }

  const current = typeof latest === 'string' ? [textBlock(latest)] : latest
  let remainingBytes = MAX_IMAGE_DATA - current.reduce((total, block) => total + (block.source?.data.length ?? 0), 0)
  let remainingChars = MAX_TRANSCRIPT_CHARS - current.reduce((total, block) => total + (block.text?.length ?? 0), 0)
  const sections = []
  for (const message of prior.reverse()) {
    if (remainingChars <= 0) break
    const text = transcriptToText([message], { maxChars: remainingChars })
    if (!text) continue
    remainingChars -= text.length + 2
    const images = []
    if (remainingBytes > 0 && message.role === 'user' && Array.isArray(message.content)) {
      for (const block of message.content.filter(retainedImage).reverse()) {
        try {
          const image = await imageBlock(ctx, block, signal)
          if (image.source.data.length > remainingBytes) continue
          remainingBytes -= image.source.data.length
          images.push(image)
        } catch {
          // The transcript still includes a placeholder for an unavailable historical image.
          signal?.throwIfAborted()
        }
      }
    }
    sections.push([textBlock(text + '\n\n'), ...images.reverse()])
  }
  if (!sections.length) return current
  return [textBlock(REPLAY_HEADING + '\n\n'), ...sections.reverse().flat(), textBlock('[USER]\n'), ...current]
}
