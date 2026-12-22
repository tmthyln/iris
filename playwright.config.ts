import {defineConfig, devices} from '@playwright/test'
import {APP_PORT} from './e2e/ports.ts'

const baseURL = `http://localhost:${APP_PORT}`

// Browser tests: the app and the real Worker, with local storage and a local
// publisher (e2e/server.ts). They share one database, so each test publishes
// feeds of its own.
export default defineConfig({
    testDir: 'e2e',
    outputDir: 'test-results',
    fullyParallel: true,
    timeout: 60_000,  // the first pages wait for Vite to bundle the dependencies
    forbidOnly: Boolean(process.env.CI),
    retries: process.env.CI ? 1 : 0,
    workers: process.env.CI ? 2 : 4,
    reporter: process.env.CI ? [['list'], ['html', {open: 'never'}]] : 'list',
    use: {baseURL, trace: 'retain-on-failure', screenshot: 'only-on-failure'},
    projects: [{name: 'chromium', use: {...devices['Desktop Chrome']}}],
    webServer: {
        command: 'node e2e/server.ts',
        url: `${baseURL}/api/feed`,
        reuseExistingServer: false,
        timeout: 90_000,
    },
})
