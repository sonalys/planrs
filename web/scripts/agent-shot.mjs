import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TIMEOUT = 30_000

function log(message) {
  console.error(`${new Date().toISOString()} ${message}`)
}

function chromiumPath() {
  const candidate = process.env.CHROMIUM_PATH || '/usr/bin/chromium-browser'
  return existsSync(candidate) ? candidate : undefined
}

function browserEnv() {
  const xdgDir = join(
    tmpdir(),
    `planrs-chromium-${process.getuid?.() ?? 'user'}`,
  )
  return {
    ...process.env,
    XDG_CONFIG_HOME: join(xdgDir, 'config'),
    XDG_DATA_HOME: join(xdgDir, 'data'),
    XDG_CACHE_HOME: join(xdgDir, 'cache'),
  }
}

async function launch() {
  const { chromium, firefox } = await import('playwright')
  const executablePath = chromiumPath()
  const env = browserEnv()
  try {
    return await chromium.launch({
      executablePath,
      args: ['--no-sandbox'],
      env,
    })
  } catch (error) {
    if (executablePath) throw error
    log(`no Chromium (${error.message.split('\n')[0]}); using Firefox`)
    return firefox.launch({ env })
  }
}

async function growToContent(page, width, height) {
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

export async function waitForShotTarget(page, target, timeout = TIMEOUT) {
  const signedIn = page.locator('button.sidebar-user[title]')
  await signedIn.waitFor({ timeout })
  if (target.pageId) {
    await page.waitForURL((url) => url.hash.includes(`/p/${target.pageId}`), {
      timeout,
    })
    if (target.blockId) {
      await page
        .locator(`[data-page-section="${target.blockId}"]`)
        .waitFor({ timeout })
    } else {
      await page
        .locator('.page-title-input, .page-title-readonly, [data-page-section]')
        .first()
        .waitFor({ timeout })
    }
  }
}

async function main() {
  const target = JSON.parse(process.env.SHOT_TARGET || '{}')
  const out = process.env.SHOT_OUT
  const width = Number(process.env.SHOT_WIDTH || 1280)
  const height = Number(process.env.SHOT_HEIGHT || 900)
  const full = process.env.SHOT_FULL === '1'

  if (!target.url || !target.cookie || !out) {
    console.error('SHOT_TARGET with url and cookie, and SHOT_OUT, are required')
    process.exit(2)
  }

  const browser = await launch()
  try {
    const context = await browser.newContext({ viewport: { width, height } })
    await context.addCookies([
      {
        name: target.cookieName || 'session',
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
    await waitForShotTarget(page, target)
    await page
      .waitForLoadState('networkidle', { timeout: 5_000 })
      .catch(() => {})
    if (full) await growToContent(page, width, height)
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
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  existsSync(resolve(process.argv[1])) &&
  realpathSync(resolve(process.argv[1])) ===
    realpathSync(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  await main()
}
