// Match model IDs, never the translated display name. GLM 5.3 Flash has vision
// even though GLM 5.3 is text-only. Preserve custom endpoints with unknown IDs.
const textOnly = [
  /^(?:z-ai-)?glm-(?:5[.-]3|4[.-]5)(?:-uncensored)?$/,
  /^deepseek-(?:chat|reasoner|v3.*|r1.*)$/,
  /^(?:llama-?3[.-][13]|gpt-oss|grok-3|qwen-?3-32b|qwen2[.]5(?!-vl)|kimi-k2-|moonshot-v1|codestral|mistral-large-latest)/
]

export function allowsImages(model?: string): boolean {
  const id = model?.trim().toLowerCase().split('/').pop()?.split(':')[0].replaceAll('_', '-') ?? ''
  return !textOnly.some(pattern => pattern.test(id))
}

export const imageWarning = 'Эта модель принимает только текст. Выберите модель с поддержкой фото или уберите изображение.'
