import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox } from 'playwright'

const manifest = JSON.parse(process.env.README_MANIFEST ?? '{}')
const outDir = process.env.README_OUT_DIR
const width = Number(process.env.README_WIDTH || 1440)
const height = Number(process.env.README_HEIGHT || 900)
const TIMEOUT = 30_000

if (!manifest.url || !manifest.cookie || !manifest.routes || !outDir) {
  console.error('README_MANIFEST and README_OUT_DIR are required')
  process.exit(2)
}

mkdirSync(outDir, { recursive: true })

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
  const executablePath = chromiumPath()
  const env = browserEnv()
  try {
    return await chromium.launch({
      executablePath,
      headless: true,
      args: [
        '--headless=new',
        '--no-sandbox',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
      ],
      env,
    })
  } catch (error) {
    if (executablePath) throw error
    console.error(`no Chromium (${error.message.split('\n')[0]}); using Firefox`)
    return firefox.launch({ env })
  }
}

async function setAppearance(patch) {
  const res = await fetch(new URL('api/graphql', manifest.url), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `${manifest.cookieName || 'session'}=${manifest.cookie}`,
    },
    body: JSON.stringify({
      query: `mutation UpdateMyAppearance($patchJson: String!) {
        updateMyAppearance(patchJson: $patchJson) { themeSelection }
      }`,
      variables: { patchJson: JSON.stringify(patch) },
    }),
  })
  if (!res.ok) {
    throw new Error(`Failed updating appearance (${res.status})`)
  }
}

async function openPreparedPage(browser, colorScheme) {
  const host = new URL(manifest.url).hostname
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme,
  })
  await context.addCookies([
    {
      name: manifest.cookieName || 'session',
      value: manifest.cookie,
      domain: host,
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
    },
  ])
  await context.route('https://tiles.openfreemap.org/**', async (route) => {
    try {
      const upstream = await fetch(route.request().url(), {
        method: route.request().method(),
      })
      const body = Buffer.from(await upstream.arrayBuffer())
      const contentType =
        upstream.headers.get('content-type') || 'application/octet-stream'
      await route.fulfill({
        status: upstream.status,
        headers: {
          'content-type': contentType,
          'access-control-allow-origin': '*',
        },
        body,
      })
    } catch {
      await route.abort()
    }
  })
  const page = await context.newPage()
  await page.goto(manifest.url, { waitUntil: 'domcontentloaded' })
  await page.locator('button.sidebar-user[title]').waitFor({ timeout: TIMEOUT })
  await page.waitForTimeout(800)
  await page.evaluate(
    ({ scheme, mapBlockId, canvasBlockId }) => {
      localStorage.setItem('planrs:offline:propertiesOpen', 'false')
      localStorage.setItem('planrs:push-prompt-seen', '1')
      localStorage.setItem('color-scheme', scheme)
      if (mapBlockId) {
        localStorage.setItem(
          `planrs:offline:blockWidth:${mapBlockId}`,
          JSON.stringify('full'),
        )
      }
      if (canvasBlockId) {
        localStorage.setItem(
          `planrs:offline:blockWidth:${canvasBlockId}`,
          JSON.stringify('full'),
        )
      }
    },
    {
      scheme: colorScheme,
      mapBlockId: manifest.mapBlockId || '',
      canvasBlockId: manifest.canvasBlockId || '',
    },
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('button.sidebar-user[title]').waitFor({ timeout: TIMEOUT })
  await page.waitForTimeout(600)
  return { context, page }
}

async function prepareShot(page, route, options = {}) {
  const hash = route.startsWith('#') ? route : `#${route}`
  await page.goto(`${manifest.url}${hash}`, { waitUntil: 'domcontentloaded' })
  await page.locator('button.sidebar-user[title]').waitFor({ timeout: TIMEOUT })
  if (options.waitFor) {
    await page.locator(options.waitFor).first().waitFor({ timeout: TIMEOUT })
  }
  await page.waitForTimeout(options.extraWaitMs ?? 900)
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    window.getSelection()?.removeAllRanges()
  })
  await page.mouse.move(0, 0)
  await page.waitForTimeout(200)
}

async function captureBuffer(page, route, options = {}) {
  await prepareShot(page, route, options)
  return page.screenshot()
}

async function capture(page, route, filename, options = {}) {
  await prepareShot(page, route, options)
  const outPath = join(outDir, filename)
  await page.screenshot({ path: outPath })
  const png = readFileSync(outPath)
  console.log(
    `saved ${outPath} (${png.readUInt32BE(16)}x${png.readUInt32BE(20)})`,
  )
}

async function saveDiagonalSplit(browser, lightPng, darkPng, filename) {
  const context = await browser.newContext({ viewport: { width, height } })
  try {
    const page = await context.newPage()
    const dataUrl = await page.evaluate(
      async ({ lightB64, darkB64, w, h }) => {
        const load = (src) =>
          new Promise((resolve, reject) => {
            const img = new Image()
            img.onload = () => resolve(img)
            img.onerror = reject
            img.src = src
          })
        const [lightImg, darkImg] = await Promise.all([
          load(`data:image/png;base64,${lightB64}`),
          load(`data:image/png;base64,${darkB64}`),
        ])
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('Canvas 2D context unavailable')

        const topX = Math.round(w * 0.59)
        const bottomX = Math.round(w * 0.41)

        ctx.drawImage(lightImg, 0, 0, w, h)

        ctx.save()
        ctx.beginPath()
        ctx.moveTo(topX, 0)
        ctx.lineTo(w, 0)
        ctx.lineTo(w, h)
        ctx.lineTo(bottomX, h)
        ctx.closePath()
        ctx.clip()
        ctx.drawImage(darkImg, 0, 0, w, h)
        ctx.restore()

        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
        ctx.shadowBlur = 14
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)'
        ctx.lineWidth = 2.5
        ctx.beginPath()
        ctx.moveTo(topX, -4)
        ctx.lineTo(bottomX, h + 4)
        ctx.stroke()
        ctx.restore()

        return canvas.toDataURL('image/png')
      },
      {
        lightB64: lightPng.toString('base64'),
        darkB64: darkPng.toString('base64'),
        w: width,
        h: height,
      },
    )
    const outPath = join(outDir, filename)
    const png = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64')
    writeFileSync(outPath, png)
    console.log(
      `saved ${outPath} (${png.readUInt32BE(16)}x${png.readUInt32BE(20)})`,
    )
  } finally {
    await context.close()
  }
}

const browser = await launch()
try {
  await setAppearance({
    theme_selection: 'installed',
    theme_installation_id: manifest.appleGlassId,
  })

  let lightHeroPng
  const glassLight = await openPreparedPage(browser, 'light')
  try {
    lightHeroPng = await captureBuffer(glassLight.page, manifest.routes.trip, {
      waitFor: 'table',
      extraWaitMs: 900,
    })
    await capture(glassLight.page, manifest.routes.map, 'map.png', {
      waitFor: '.maplibregl-ctrl-attrib:not(.maplibregl-attrib-empty)',
      extraWaitMs: 2500,
    })
    await capture(glassLight.page, manifest.routes.remodel, 'canvas.png', {
      waitFor: '.canvas-root',
      extraWaitMs: 1200,
    })
    await capture(glassLight.page, manifest.routes.chores, 'chores.png', {
      waitFor: '.recurring-card',
      extraWaitMs: 800,
    })
    await capture(glassLight.page, manifest.routes.shareGraph, 'sharing.png', {
      waitFor: 'canvas',
      extraWaitMs: 1000,
    })
  } finally {
    await glassLight.context.close()
  }

  let darkHeroPng
  const glassDark = await openPreparedPage(browser, 'dark')
  try {
    darkHeroPng = await captureBuffer(glassDark.page, manifest.routes.trip, {
      waitFor: 'table',
      extraWaitMs: 900,
    })
  } finally {
    await glassDark.context.close()
  }

  await saveDiagonalSplit(browser, lightHeroPng, darkHeroPng, 'hero.png')

  await setAppearance({
    theme_selection: 'default',
    theme_installation_id: null,
  })
} finally {
  await browser.close()
}
