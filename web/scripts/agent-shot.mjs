// A screenshot of a page of this checkout's preview, for sessions without
// the in-app browser tools. Run by `scripts/agent-env.sh shot`, which looks
// the target up with web/scripts/agent-session.ts and passes:
//
//   SHOT_TARGET  JSON: url, pageId, blockId, title, slug, host, cookie
//   SHOT_OUT     the PNG to write
//   SHOT_WIDTH, SHOT_HEIGHT, SHOT_FULL ("1" for the whole page)
//   CHROMIUM_PATH, optionally
//
// It opens the page signed in with the preview's session cookie, waits as
// the browser snippet does (the page's route, then its last block), and
// prints `screenshot <path> (<title>, <w>x<h>)`. Everything else goes to
// stderr, which the caller keeps in a log.

import { existsSync, readFileSync } from 'node:fs'
import { chromium, firefox } from 'playwright'

const target = JSON.parse(process.env.SHOT_TARGET ?? '{}')
const out = process.env.SHOT_OUT
const width = Number(process.env.SHOT_WIDTH || 1280)
const height = Number(process.env.SHOT_HEIGHT || 900)
const full = process.env.SHOT_FULL === '1'
const TIMEOUT = 30_000

function log(message) {
  console.error(`${new Date().toISOString()} ${message}`)
}

/** The system Chromium, as web/vitest.browser.config.ts picks it. */
function chromiumPath() {
  const candidate = process.env.CHROMIUM_PATH || '/usr/bin/chromium-browser'
  return existsSync(candidate) ? candidate : undefined
}

/** Chromium, the system one first; Firefox only when no Chromium runs. */
async function launch() {
  const executablePath = chromiumPath()
  try {
    return await chromium.launch({ executablePath, args: ['--no-sandbox'] })
  } catch (error) {
    if (executablePath) throw error
    log(`no Chromium (${error.message.split('\n')[0]}); using Firefox`)
    return firefox.launch()
  }
}

/**
 * The app scrolls inside its main area, not the document, so a full-page
 * capture first grows the viewport by what that area hides.
 */
async function growToContent(page) {
  const hidden = await page.evaluate(() => {
    let most = 0
    for (const element of document.querySelectorAll('*')) {
      const style = getComputedStyle(element)
      if (!/(auto|scroll)/.test(style.overflowY)) continue
      most = Math.max(most, element.scrollHeight - element.clientHeight)
    }
    return most
  })
  if (hidden > 0) {
    await page.setViewportSize({ width, height: height + hidden })
  }
}

if (!target.url || !target.cookie || !out) {
  console.error('SHOT_TARGET with url and cookie, and SHOT_OUT, are required')
  process.exit(2)
}

const browser = await launch()
try {
  const context = await browser.newContext({ viewport: { width, height } })
  await context.addCookies([
    {
      name: 'session',
      value: target.cookie,
      domain: target.host,
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
    },
  ])
  const page = await context.newPage()
  page.on('console', (message) =>
    log(`console.${message.type()}: ${message.text()}`),
  )
  page.on('pageerror', (error) => log(`pageerror: ${error.message}`))
  await page.goto(target.url)
  const signedIn = page.locator('button.sidebar-user[title]')
  if (target.pageId) {
    // An opened page puts its folder into the address, then its content
    // arrives; the last block is rendered last.
    await page.waitForURL(
      (url) =>
        url.hash.includes('/w/') && url.hash.includes(`/p/${target.pageId}`),
      { timeout: TIMEOUT },
    )
    if (target.blockId) {
      await page
        .locator(`[data-page-section="${target.blockId}"]`)
        .waitFor({ timeout: TIMEOUT })
    }
  } else {
    await signedIn.waitFor({ timeout: TIMEOUT })
  }
  if ((await signedIn.count()) === 0)
    throw new Error('the app is not signed in')
  // Fonts and images that the content just asked for.
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
  if (full) await growToContent(page)
  await page.screenshot({ path: out, fullPage: full })
  const png = readFileSync(out)
  const title =
    target.title ?? (await page.title()).replace(/\s*·\s*planrs$/, '')
  console.log(
    `screenshot ${out} (${title}, ${png.readUInt32BE(16)}x${png.readUInt32BE(20)})`,
  )
} finally {
  await browser.close()
}
