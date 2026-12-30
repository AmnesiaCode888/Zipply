import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version?: string; releaseVersion?: string }
const appVersion = pkg.releaseVersion || pkg.version || '0.2.9'
const versionDefine = { __APP_VERSION__: JSON.stringify(appVersion) }

export default defineConfig({
  main: {
    plugins: [
      externalizeDepsPlugin(),
      {
        name: 'local-dictation-server',
        generateBundle() {
          const fileName = 'scripts/local-stt-server.py'
          this.emitFile({ type: 'asset', fileName, source: readFileSync(resolve(__dirname, fileName)) })
        }
      }
    ],
    define: versionDefine,
    build: {
      rollupOptions: {
        external: ['playwright-core'],
        output: {
          banner: chunk => chunk.isEntry
            ? readFileSync(resolve(__dirname, 'src/main/startup-report.cjs'), 'utf8') + '\ntry {'
            : '',
          footer: chunk => chunk.isEntry ? '} catch (error) { zipplyBootFailure(error); throw error }' : ''
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    define: versionDefine
  },
  renderer: {
    define: versionDefine,
    build: {
      assetsInlineLimit: 0
    }
  }
})
