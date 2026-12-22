/**
 * What the browser tests run against (`webServer` in playwright.config.ts):
 * the app in Vite's dev server with the real Worker on a new, empty local
 * database, apart from the one `npm run dev` uses, and a publisher whose feeds
 * the tests write.
 */
import {execFileSync} from 'node:child_process'
import {rmSync} from 'node:fs'
import {createServer as createHttpServer} from 'node:http'
import path from 'node:path'
import {cloudflare} from '@cloudflare/vite-plugin'
import vue from '@vitejs/plugin-vue'
import {createServer} from 'vite'
import {VitePWA as vitePWA} from 'vite-plugin-pwa'
import {APP_PORT, PUBLISHER_PORT} from './ports.ts'

const root = path.join(import.meta.dirname, '..')
const state = path.join(root, '.wrangler/e2e')

/* ── The publisher: PUT /name stores a feed's XML, GET /name answers it ── */

const feeds = new Map<string, string>()
createHttpServer((request, response) => {
    const name = new URL(request.url ?? '/', 'http://localhost').pathname
    if (request.method === 'PUT') {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', () => {
            feeds.set(name, Buffer.concat(chunks).toString())
            response.writeHead(204).end()
        })
        return
    }
    const feed = feeds.get(name)
    if (feed === undefined) response.writeHead(404).end()
    else response.writeHead(200, {'content-type': 'application/rss+xml'}).end(feed)
}).listen(PUBLISHER_PORT, 'localhost')

/* ── The app ── */

rmSync(state, {recursive: true, force: true})
execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: {...process.env, CI: '1'},
})

const server = await createServer({
    root,
    configFile: false,
    cacheDir: path.join(root, 'node_modules/.vite-e2e'),
    server: {port: APP_PORT, strictPort: true},
    plugins: [
        vue(),
        cloudflare({
            config: {main: path.join(import.meta.dirname, 'worker.ts')},
            persistState: {path: state},
            remoteBindings: false,
        }),
        // Only for `virtual:pwa-register`; without a service worker every test loads the code as it is.
        vitePWA({strategies: 'injectManifest', srcDir: 'src', filename: 'sw.ts', devOptions: {enabled: false}}),
    ],
    define: {'import.meta.vitest': 'undefined'},
})
await server.listen()
