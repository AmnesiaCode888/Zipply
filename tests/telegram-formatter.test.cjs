const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const code = buildSync({
    entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
  }).outputFiles[0].text
  const filename = path.resolve(file)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

test('TelegramHtmlFormatter escapes HTML and converts markdown formatting', () => {
  const { markdownToTelegramHtml } = load('src/main/services/telegram/TelegramHtmlFormatter.ts')
  const md = [
    '# Заголовок',
    '',
    'Текст с **жирным**, *курсивом*, `кодом <tag>` и [ссылкой](https://zipply.my).',
    '',
    '```ts',
    'const x = a < b && c > d',
    '```'
  ].join('\n')

  const html = markdownToTelegramHtml(md)
  assert.match(html, /<b>Заголовок<\/b>/)
  assert.match(html, /<b>жирным<\/b>/)
  assert.match(html, /<i>курсивом<\/i>/)
  assert.match(html, /<code>кодом &lt;tag&gt;<\/code>/)
  assert.match(html, /<a href="https:\/\/zipply\.my">ссылкой<\/a>/)
  assert.match(html, /<pre><code class="language-ts">const x = a &lt; b &amp;&amp; c &gt; d<\/code><\/pre>/)
})

test('TelegramHtmlFormatter builds expandable blockquotes and splits long text', () => {
  const { buildExpandableBlockquote, splitTelegramMessage } = load('src/main/services/telegram/TelegramHtmlFormatter.ts')
  const block = buildExpandableBlockquote('Размышления', 'Шаг 1 <ok>\nШаг 2')
  assert.equal(block, '<b>Размышления</b>\n<blockquote expandable>Шаг 1 &lt;ok&gt;\nШаг 2</blockquote>')

  const longLine = 'A'.repeat(2500) + '\n' + 'B'.repeat(2500)
  const chunks = splitTelegramMessage(longLine, 4096)
  assert.equal(chunks.length, 2)
  assert.ok(chunks.every(c => c.length <= 4096))
})
