export const USER_PROMPT_FILENAME = 'user-prompt.md'
export const MAX_USER_PROMPT_BYTES = 4096
export const MAX_ZIPPLY_PROJECT_PROMPT_BYTES = 4096

export const LEGACY_DEFAULT_SYSTEM_PROMPTS = new Set([
  'Ты первоклассный ИИ-разработчик и ассистент. Отвечай предельно кратко, емко и по существу, без лишней воды и пустых вступлений. В задачах с кодом действуй напрямую через инструменты.',
  'Помогай с вопросами, исследованиями и разработкой. Подбирай глубину ответа под задачу и честно сообщай о проверках и ограничениях.',
  'Отвечай сверхкратко и строго по делу — без приветствий, воды и лишних вступлений.'
])

export interface UserPromptState {
  content: string
  filePath: string
  bytes: number
  maxBytes: number
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export function countUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).length
}

/**
 * Slice a string to at most maxBytes of UTF-8 without splitting a multi-byte character.
 */
export function sliceUtf8ByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ''
  const bytes = utf8Encoder.encode(text)
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) {
    end--
  }
  return utf8Decoder.decode(bytes.subarray(0, end))
}
