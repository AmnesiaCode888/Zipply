import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AutoUpdater } from 'electron'

// Hand the already verified ZIP to Squirrel.Mac. It verifies the app's code
// signature and stages the replacement with the operating system.
export async function stageMacUpdate(updater: AutoUpdater, file: string, version: string): Promise<void> {
  const size = (await stat(file)).size
  const secret = '/' + randomUUID()
  let origin = ''
  const server = createServer((req, res) => {
    if (!origin || req.method !== 'GET') {
      res.writeHead(404).end()
      return
    }
    if (req.url === secret) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ url: origin + secret + '/update.zip', name: version })
      )
    } else if (req.url === secret + '/update.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': size })
      const stream = createReadStream(file)
      stream.on('error', () => res.destroy())
      res.on('close', () => stream.destroy())
      stream.pipe(res)
    } else {
      res.writeHead(404).end()
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error): void => {
        clearTimeout(timeout)
        updater.removeListener('error', failed)
        updater.removeListener('update-not-available', unavailable)
        updater.removeListener('update-downloaded', downloaded)
        if (error) reject(error)
        else resolve()
      }
      const failed = () => finish(new Error('macOS не приняла пакет обновления. Проверьте подпись или установите DMG вручную.'))
      const unavailable = () => finish(new Error('macOS не нашла подходящее обновление.'))
      const downloaded = () => finish()
      const timeout = setTimeout(failed, 90000)
      updater.once('error', failed)
      updater.once('update-not-available', unavailable)
      updater.once('update-downloaded', downloaded)
      try {
        updater.setFeedURL({ url: origin + secret })
        updater.checkForUpdates()
      } catch {
        failed()
      }
    })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
