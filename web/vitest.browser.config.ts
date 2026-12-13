import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

// Use the browser that is available on this machine instead of requiring a
// separate `playwright install` step. Playwright's bundled Chromium is used
// when CHROMIUM_PATH is not set and the system package is not found.
const chromiumPath =
  process.env.CHROMIUM_PATH ??
  (existsSync('/usr/bin/chromium-browser')
    ? '/usr/bin/chromium-browser'
    : undefined)

export default defineConfig({
  plugins: [svelte()],
  optimizeDeps: {
    include: ['katex', 'emoji-picker-element/picker'],
    exclude: ['maplibre-gl'],
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
    conditions: ['browser'],
  },
  test: {
    include: ['src/**/*.browser.test.ts'],
    globalSetup: ['./src/test/global-setup.ts'],
    setupFiles: ['./src/test/browser-setup.ts'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: {
          executablePath: chromiumPath,
          args: ['--no-sandbox'],
        },
        contextOptions: {
          hasTouch: true,
          isMobile: true,
        },
      }),
      instances: [{ browser: 'chromium' }],
      // Touch/mobile layout: the sidebar menu button and menu z-index rules
      // are only active below the 860px breakpoint.
      viewport: { width: 414, height: 896 },
    },
  },
})
