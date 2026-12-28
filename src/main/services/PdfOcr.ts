import { execFile } from 'node:child_process'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const LANGUAGES = new Set(['eng', 'rus', 'rus+eng'])
const MAX_PNG_BYTES = 16 * 1024 * 1024
const MAX_PAGE_PIXELS = 8_000_000

export async function recognizePdfPage(input: Uint8Array, language: string, run = execFile): Promise<string> {
  if (!(input instanceof Uint8Array) || input.length < 24 || input.length > MAX_PNG_BYTES) {
    throw new Error('Для распознавания нужна страница PNG размером до 16 МБ.')
  }
  const bytes = Buffer.from(input)
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString('ascii', 12, 16) !== 'IHDR'
      || !width || !height || width * height > MAX_PAGE_PIXELS) {
    throw new Error('Недопустимый формат или размер страницы.')
  }
  if (!LANGUAGES.has(language)) throw new Error('Выберите язык распознавания.')

  return new Promise((resolve, reject) => {
    const child = run('tesseract', ['stdin', 'stdout', '-l', language], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024
    }, (error, stdout) => {
      if (!error) { resolve(stdout.trim()); return }
      if (error.code === 'ENOENT') {
        reject(new Error('Установите Tesseract OCR и добавьте его в PATH, затем перезапустите Zipply.'))
      } else if (error.killed) {
        reject(new Error('Распознавание превысило лимит времени или размера результата.'))
      } else {
        reject(new Error('Распознавание не удалось. Проверьте, что в Tesseract установлен выбранный язык.'))
      }
    })
    child.stdin?.on('error', () => { /* The process callback reports the failure. */ })
    child.stdin?.end(bytes)
  })
}
