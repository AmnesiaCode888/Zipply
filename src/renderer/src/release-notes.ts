import MarkdownIt from 'markdown-it'

const markdown = new MarkdownIt({ html: false, breaks: true })
markdown.disable('image') // Release images have a separate, validated field.
markdown.validateLink = url => {
  try {
    const target = new URL(url)
    return target.protocol === 'https:' && !target.username && !target.password
  } catch {
    return false
  }
}
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index].attrSet('target', '_blank')
  tokens[index].attrSet('rel', 'noopener noreferrer')
  return renderer.renderToken(tokens, index, options)
}

export function renderReleaseNotes(element: HTMLElement, notes: string): void {
  if (element.dataset.releaseNotes === notes) return
  const template = document.createElement('template')
  template.innerHTML = markdown.render(notes.slice(0, 12000))
  element.replaceChildren(template.content)
  element.dataset.releaseNotes = notes
}
