import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

const chromiumPath =
  process.env.CHROMIUM_PATH !== undefined
    ? process.env.CHROMIUM_PATH || undefined
    : !process.env.CI && existsSync('/usr/bin/chromium-browser')
      ? '/usr/bin/chromium-browser'
      : undefined
const chromiumXdgDir = join(
  tmpdir(),
  `planrs-chromium-${process.getuid?.() ?? 'user'}`,
)
const chromiumEnv = {
  ...process.env,
  XDG_CONFIG_HOME: join(chromiumXdgDir, 'config'),
  XDG_DATA_HOME: join(chromiumXdgDir, 'data'),
  XDG_CACHE_HOME: join(chromiumXdgDir, 'cache'),
}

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
          ...(chromiumPath
            ? { executablePath: chromiumPath }
            : { channel: 'chromium' }),
          args: [
            '--no-sandbox',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
          ],
          env: chromiumEnv,
        },
        contextOptions: {
          hasTouch: true,
          isMobile: true,
          reducedMotion: 'reduce',
        },
      }),
      instances: [{ browser: 'chromium' }],
      viewport: { width: 414, height: 896 },
    },
  },
})
