import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createStarterCustomTheme,
  defaultThemeManifest,
  hasCustomDefaultOptions,
  resolveDefaultPreview,
} from './builtins'
import {
  accentTokensForHue,
  compileThemeCss,
  resolveEffectiveScheme,
} from './compiler'
import {
  auditThemeContrast,
  contrastRatio,
  parseRgba,
  resolveThemeColor,
} from './contrast'
import {
  extractThemePreview,
  parseHueOptionValue,
  parseThemeManifestJson,
  type ThemeManifest,
  validateThemeColor,
  validateThemeManifest,
  validateThemeTokenValue,
} from './schema'

describe('theme model validation, contrast, and compiler', () => {
  it('validates allowlisted tokens and rejects dangerous CSS constructs', () => {
    expect(validateThemeTokenValue('--accent', '#0066cc')).toBeNull()
    expect(
      validateThemeTokenValue(
        '--shell-bg',
        'radial-gradient(circle at 20% 20%, #e0ecff, #f8fafc)',
      ),
    ).toBeNull()
    expect(
      validateThemeTokenValue(
        '--sidebar-backdrop',
        'blur(24px) saturate(180%)',
      ),
    ).toBeNull()

    expect(validateThemeTokenValue('--unknown-token', '#fff')).not.toBeNull()
    expect(
      validateThemeTokenValue('--shell-bg', 'url(https://evil.test/bg.png)'),
    ).not.toBeNull()
    expect(
      validateThemeTokenValue('--accent', '#000; } body { display: none'),
    ).not.toBeNull()
    expect(
      validateThemeTokenValue('--accent', 'rgb(0, 0, 0) extra(1)'),
    ).not.toBeNull()
    expect(validateThemeTokenValue('--accent', 'rgb(NaN, 0, 0)')).not.toBeNull()
    expect(
      validateThemeTokenValue('--sidebar-backdrop', 'blur(90px)'),
    ).not.toBeNull()
    expect(validateThemeTokenValue('--shell-padding', '64px')).not.toBeNull()
    const safeSvgUri = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#0066cc"/></svg>')}`
    expect(validateThemeTokenValue('--shell-bg-image', safeSvgUri)).toBeNull()
    expect(validateThemeTokenValue('--shell-bg-image', 'none')).toBeNull()
    expect(
      validateThemeTokenValue('--shell-bg-image', `url("${safeSvgUri}")`),
    ).not.toBeNull()
    expect(
      validateThemeTokenValue('--shell-bg-image', `${safeSvgUri}\n`),
    ).not.toBeNull()

    for (const hostileSvg of [
      '<svg><iframe src="https://evil.test"/></svg>',
      '<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
      '<svg onload = "alert(1)"/>',
      '<svg><a href="&#104;ttps://evil.test">x</a></svg>',
      '<svg><image href="https://evil.test/p.png"/></svg>',
    ]) {
      const uri = `data:image/svg+xml;base64,${btoa(hostileSvg)}`
      expect(validateThemeTokenValue('--shell-bg-image', uri)).not.toBeNull()
    }
    expect(validateThemeColor('#0066cc')).toBeNull()
    expect(validateThemeColor('#000; } body { color: red')).not.toBeNull()
    expect(validateThemeColor('var(--shell-padding)')).not.toBeNull()
  })
  it('validates manifest icon, strict semver, choice swatches, boolean options, and color targets', () => {
    const starter = createStarterCustomTheme()
    const badIcon: ThemeManifest = {
      ...starter,
      icon: 'https://evil.test/icon.png',
    }
    expect(validateThemeManifest(badIcon).some((p) => p.field === 'icon')).toBe(
      true,
    )

    const badVersion: ThemeManifest = { ...starter, version: '01.0.0' }
    expect(
      validateThemeManifest(badVersion).some((p) => p.field === 'version'),
    ).toBe(true)

    const badOptions: ThemeManifest = {
      ...starter,
      options: [
        {
          key: 'preset',
          label: 'Preset',
          kind: 'choice',
          default: 'a',
          choices: [
            {
              value: 'a',
              label: 'A',
              swatch: '#000; } body { display: none',
            },
          ],
        },
        {
          key: 'flag',
          label: 'Flag',
          kind: 'boolean',
          default: 'not-a-bool',
          true_tokens: { '--unknown': '#fff' },
        },
        {
          key: 'tint',
          label: 'Tint',
          kind: 'color',
          default: '#0066cc',
          target_tokens: ['--shell-padding'],
        },
      ],
    }
    const problems = validateThemeManifest(badOptions)
    expect(problems.some((p) => p.field.includes('swatch'))).toBe(true)
    expect(problems.some((p) => p.field === 'options[1].default')).toBe(true)
    expect(problems.some((p) => p.field.includes('true_tokens'))).toBe(true)
    expect(problems.some((p) => p.field.includes('target_tokens'))).toBe(true)
  })
  it('audits WCAG 2.1 contrast with 14-pair parity (including translucent glass surfaces)', () => {
    const white = parseRgba('#ffffff')!
    const black = parseRgba('#000000')!
    expect(contrastRatio(white, black)).toBeCloseTo(21, 1)
    expect(parseRgba('#fzz')).toBeNull()

    const starter = createStarterCustomTheme()
    expect(validateThemeManifest(starter)).toEqual([])
    const report = auditThemeContrast(starter)
    expect(report.passed).toBe(true)

    const broken: ThemeManifest = structuredClone(starter)
    broken.variants.light!.tokens['--text'] = '#999999'
    broken.variants.light!.tokens['--main-bg'] = 'rgba(255, 255, 255, 0.8)'
    broken.variants.light!.tokens['--main-bg-opaque'] = '#ffffff'
    const badReport = auditThemeContrast(broken)
    expect(badReport.passed).toBe(false)
    expect(
      badReport.issues.some(
        (i) =>
          i.foreground_token === '--text' &&
          i.background_token === '--main-bg' &&
          i.level === 'fail',
      ),
    ).toBe(true)
    const oklchTheme: ThemeManifest = structuredClone(starter)
    oklchTheme.variants.light!.tokens['--text'] = 'oklch(30% 0.05 240)'
    const warnReport = auditThemeContrast(oklchTheme)
    expect(
      warnReport.issues.some(
        (i) => i.foreground_token === '--text' && i.level === 'warning',
      ),
    ).toBe(true)
  })
  it('compiles @layer tokens, theme with root/canvas scopes, wrapped wallpaper URI, and scheme locks', () => {
    const safeSvgUri = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4" fill="#0b1220"/></svg>')}`
    const manifest: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.glass',
      name: 'Glass',
      version: '1.0.0',
      schemes: 'dark',
      variants: {
        dark: {
          tokens: {
            '--bg': '#0b1220',
            '--shell-bg-image': safeSvgUri,
            '--accent': '#38bdf8',
            '--canvas-paper': '#0f172a',
          },
        },
      },
      options: [
        {
          key: 'accent',
          label: 'Accent',
          kind: 'color',
          default: '#38bdf8',
          target_tokens: ['--accent'],
        },
      ],
    }

    expect(resolveEffectiveScheme(manifest, 'light')).toBe('dark')
    const compiled = compileThemeCss(manifest, 'light', { accent: '#facc15' })
    expect(compiled.effectiveScheme).toBe('dark')
    expect(
      compiled.css.startsWith('@layer tokens, theme;\n@layer theme {'),
    ).toBe(true)
    expect(compiled.css).toContain(`--shell-bg-image: url("${safeSvgUri}");`)
    expect(compiled.css).toContain('--accent: #facc15;')
    expect(compiled.css).toContain('--on-accent: #0f172a;')
    expect(compiled.css).toContain('.canvas-root, .map-card, .access-graph-viewport')
    expect(compiled.css).toContain('--canvas-paper: #0f172a;')
    expect(compiled.themeColor).toBe('#0b1220')

    const preview = extractThemePreview(manifest)
    expect(preview.light).toBeNull()
    expect(preview.dark?.accent).toBe('#38bdf8')
  })
  it('normalizes unitless zero length tokens to 0px and scopes themed scrollbar rules to themes declaring scrollbar tokens', () => {
    const manifest: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.zero-and-scroll',
      name: 'Zero Length & Scroll',
      version: '1.0.0',
      schemes: 'dark',
      variants: {
        dark: {
          tokens: {
            '--shell-padding': '0',
            '--topbar-margin': '0.0',
            '--topbar-radius': '0',
            '--scrollbar-thumb': 'rgba(241, 245, 251, 0.48)',
            '--scrollbar-track': 'transparent',
          },
        },
      },
    }
    const compiled = compileThemeCss(manifest, 'dark')
    expect(compiled.css).toContain('--shell-padding: 0px;')
    expect(compiled.css).toContain('--topbar-margin: 0px;')
    expect(compiled.css).toContain('--topbar-radius: 0px;')
    expect(compiled.css).toContain(
      '.main,\n  .main-scrollbar-proxy {\n    scrollbar-width: thin;',
    )
    expect(compiled.css).toContain('@supports not (scrollbar-color: auto)')

    const noScrollbar: ThemeManifest = {
      ...manifest,
      variants: { dark: { tokens: { '--accent': '#38bdf8' } } },
    }
    expect(compileThemeCss(noScrollbar, 'dark').css).not.toContain(
      'scrollbar-width',
    )
  })
  it('parses valid theme JSON and rejects invalid JSON payloads', () => {
    const starter = createStarterCustomTheme()
    const ok = parseThemeManifestJson(JSON.stringify(starter))
    expect(ok.problems).toEqual([])
    expect(ok.manifest?.id).toBe('custom.my-theme')

    const bad = parseThemeManifestJson('{not json')
    expect(bad.manifest).toBeNull()
    expect(bad.problems.length).toBeGreaterThan(0)
  })
  it('validates and compiles .map-card scoped map basemap and palette tokens', () => {
    for (const style of ['bright', 'liberty', 'positron', 'dark', 'fiord']) {
      expect(validateThemeTokenValue('--map-style', style)).toBeNull()
    }
    expect(
      validateThemeTokenValue('--map-style', 'https://evil.example/style.json'),
    ).not.toBeNull()
    expect(validateThemeTokenValue('--map-style', 'streets')).not.toBeNull()
    expect(validateThemeTokenValue('--map-style', 'var(--bg)')).not.toBeNull()
    expect(validateThemeTokenValue('--bg', 'var(--map-style)')).not.toBeNull()
    expect(validateThemeTokenValue('--map-bg', '#edf3fc')).toBeNull()
    expect(validateThemeTokenValue('--map-water', '#b8d7fb')).toBeNull()
    expect(
      validateThemeTokenValue('--map-road', 'url(https://evil.example/r)'),
    ).not.toBeNull()

    const badOptionManifest: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'acme.bad-map-opt',
      name: 'Bad Map Opt',
      version: '1.0.0',
      schemes: 'dark',
      variants: { dark: { tokens: { '--bg': '#121720' } } },
      options: [
        {
          key: 'bad',
          label: 'Bad',
          kind: 'color',
          default: '#123456',
          target_tokens: ['--map-style'],
        },
      ],
    }
    expect(validateThemeManifest(badOptionManifest).length).toBeGreaterThan(0)

    const manifest: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'acme.map-theme',
      name: 'Map Theme',
      version: '1.0.0',
      schemes: 'both',
      variants: {
        light: {
          tokens: {
            '--map-style': 'positron',
            '--map-bg': '#f3f2ed',
          },
        },
        dark: {
          tokens: {
            '--map-style': 'dark',
            '--map-bg': '#121720',
            '--map-water': '#1b2636',
            '--map-label': '#dde4ee',
          },
        },
      },
      options: [
        {
          key: 'palette',
          label: 'Palette',
          kind: 'choice',
          default: 'default',
          choices: [
            { value: 'default', label: 'Default' },
            {
              value: 'ocean',
              label: 'Ocean',
              light_tokens: { '--map-water': '#94d5f4' },
              dark_tokens: { '--map-style': 'fiord', '--map-water': '#0e375c' },
            },
          ],
        },
      ],
    }
    expect(validateThemeManifest(manifest)).toEqual([])
    const compiled = compileThemeCss(manifest, 'dark')
    expect(compiled.canvasTokens['--map-style']).toBe('dark')
    expect(compiled.canvasTokens['--map-bg']).toBe('#121720')
    expect(compiled.css).toContain(
      '.canvas-root, .map-card, .access-graph-viewport {',
    )
    expect(compiled.css).toContain('--map-style: dark;')
    expect(compiled.css).toContain('--map-water: #1b2636;')

    const oceanDark = compileThemeCss(manifest, 'dark', { palette: 'ocean' })
    expect(oceanDark.canvasTokens['--map-style']).toBe('fiord')
    expect(oceanDark.canvasTokens['--map-water']).toBe('#0e375c')
    const oceanLight = compileThemeCss(manifest, 'light', { palette: 'ocean' })
    expect(oceanLight.canvasTokens['--map-style']).toBe('positron')
    expect(oceanLight.canvasTokens['--map-water']).toBe('#94d5f4')
  })
  it('validates built-in Default manifest, preserves zero overrides at defaults, guarantees >=4.5:1 WCAG contrast for all 361 hues, uses oklab tinting, and carries options into forks', () => {
    const defaultManifest = defaultThemeManifest()
    expect(validateThemeManifest(defaultManifest)).toEqual([])
    const contrast = auditThemeContrast(defaultManifest)
    expect(contrast.passed).toBe(true)
    expect(hasCustomDefaultOptions({})).toBe(false)
    expect(compileThemeCss(defaultManifest, 'light', {}).css).toBe('')
    expect(compileThemeCss(defaultManifest, 'dark', {}).css).toBe('')
    expect(
      compileThemeCss(defaultManifest, 'light', {
        accent: 'blue',
        surface_tint: 'neutral',
        corners: 'default',
        layout: 'docked',
      }).css,
    ).toBe('')
    expect(parseHueOptionValue('hue:0')).toBe(0)
    expect(parseHueOptionValue('hue:215')).toBe(215)
    expect(parseHueOptionValue('hue:360')).toBe(360)
    expect(parseHueOptionValue('hue:361')).toBeNull()
    expect(parseHueOptionValue('hue:042')).toBeNull()
    expect(parseHueOptionValue('hue:-1')).toBeNull()
    const lightPage = parseRgba('#ffffff')!
    const darkPage = parseRgba('#252525')!
    for (let deg = 0; deg <= 360; deg += 1) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = accentTokensForHue(deg, scheme)
        const accent = parseRgba(tokens['--accent']!)!
        const onAccent = parseRgba(tokens['--on-accent']!)!
        const page = scheme === 'light' ? lightPage : darkPage
        expect(contrastRatio(accent, page)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(accent, onAccent)).toBeGreaterThanOrEqual(4.5)
      }
    }
    const customOptions = {
      accent: 'hue:285',
      surface_tint: 'subtle',
      corners: 'rounded',
      layout: 'floating',
    }
    expect(hasCustomDefaultOptions(customOptions)).toBe(true)
    const compiled = compileThemeCss(
      defaultManifest,
      'light',
      customOptions,
    )
    expect(compiled.css).toContain('@layer theme')
    expect(compiled.css).toContain('color-mix(in oklab,')
    expect(compiled.css).not.toContain('in oklch')
    expect(compiled.css).toContain('--shell-padding: 10px;')
    expect(compiled.css).toContain('--radius-card: 16px;')

    const preview = resolveDefaultPreview(customOptions)
    expect(preview.light?.accent).toBe(
      accentTokensForHue(285, 'light')['--accent'],
    )
    expect(preview.dark?.accent).toBe(
      accentTokensForHue(285, 'dark')['--accent'],
    )
    const forked = createStarterCustomTheme(null, {
      ...customOptions,
      surface_tint: 'rich',
    })
    expect(forked.variants.light?.tokens['--accent']).toBe(
      accentTokensForHue(285, 'light')['--accent'],
    )
    expect(forked.variants.light?.tokens['--bg']).toMatch(/^#[0-9a-f]{6}$/)
    expect(forked.variants.dark?.tokens['--surface']).toMatch(/^#[0-9a-f]{6}$/)
    expect(forked.variants.light?.tokens['--shell-padding']).toBe('10px')
    expect(forked.variants.dark?.tokens['--radius-card']).toBe('16px')
    expect(validateThemeManifest(forked)).toEqual([])
    const forkedAudit = auditThemeContrast(forked)
    expect(forkedAudit.passed).toBe(true)
    expect(forkedAudit.issues).toEqual([])
    const lightSurfaces = ['#ffffff', '#fafaf8', '#f5f5f2'].map(
      (hex) => parseRgba(hex)!,
    )
    const darkSurfaces = ['#252525', '#2b2b29', '#171717'].map(
      (hex) => parseRgba(hex)!,
    )
    for (let deg = 0; deg <= 360; deg += 1) {
      const lt = accentTokensForHue(deg, 'light')
      const lAccent = parseRgba(lt['--accent']!)!
      const lFg = parseRgba(lt['--on-accent']!)!
      expect(contrastRatio(lAccent, lFg)).toBeGreaterThanOrEqual(4.5)
      for (const bg of lightSurfaces) {
        expect(contrastRatio(lAccent, bg)).toBeGreaterThanOrEqual(4.5)
      }

      const dk = accentTokensForHue(deg, 'dark')
      const dAccent = parseRgba(dk['--accent']!)!
      const dFg = parseRgba(dk['--on-accent']!)!
      expect(contrastRatio(dAccent, dFg)).toBeGreaterThanOrEqual(4.5)
      for (const bg of darkSurfaces) {
        expect(contrastRatio(dAccent, bg)).toBeGreaterThanOrEqual(4.5)
      }
    }
    const baseHueManifest: ThemeManifest = {
      ...defaultManifest,
      options: [
        {
          key: 'tint',
          label: 'Tint',
          kind: 'hue',
          default: 'hue:211',
          choices: [],
        },
      ],
    }
    expect(validateThemeManifest(baseHueManifest)).toEqual([])

    const badHueManifest: ThemeManifest = {
      ...defaultManifest,
      options: [
        {
          key: 'tint',
          label: 'Tint',
          kind: 'hue',
          default: 'hue:211',
          target_tokens: ['--accent'],
          choices: [
            { value: 'hue:120', label: 'Reserved' },
            { value: 'ocean', label: 'Ocean' },
            { value: 'ocean', label: 'Ocean dup' },
            { value: 'bad\u0007', label: '   ' },
          ],
        },
      ],
    }
    const hueProblems = validateThemeManifest(badHueManifest).map(
      (p) => p.field,
    )
    expect(hueProblems).toContain('options[0].target_tokens')
    expect(hueProblems).toContain('options[0].choices[0].value')
    expect(hueProblems).toContain('options[0].choices[2].value')
    expect(hueProblems).toContain('options[0].choices[3].value')
    expect(hueProblems).toContain('options[0].choices[3].label')

    const tooManyChoices: ThemeManifest = {
      ...defaultManifest,
      options: [
        {
          key: 'tint',
          label: 'Tint',
          kind: 'hue',
          default: 'hue:211',
          choices: Array.from({ length: 17 }, (_, i) => ({
            value: `p${i}`,
            label: `Preset ${i}`,
          })),
        },
      ],
    }
    expect(
      validateThemeManifest(tooManyChoices).some(
        (p) => p.field === 'options[0].choices',
      ),
    ).toBe(true)
  })
  it('evaluates nested sRGB color-mix tokens and validates shipped Apple Glass theme across options', () => {
    const nested = resolveThemeColor(
      {
        '--popover-bg-opaque': '#2c1628',
        '--accent': '#fb7185',
        '--popover-bg':
          'color-mix(in srgb, color-mix(in srgb, var(--popover-bg-opaque) 90%, var(--accent)) 58%, transparent)',
      },
      'dark',
      '--popover-bg',
    )
    expect(nested).not.toBeNull()
    expect(nested?.a).toBeCloseTo(0.58, 5)
    expect(nested?.r).toBeCloseTo(0.9 * (0x2c / 255) + 0.1 * (0xfb / 255), 3)

    const raw = readFileSync(
      resolve(process.cwd(), '../themes/apple-glass/theme.json'),
      'utf8',
    )
    const parsed = parseThemeManifestJson(raw)
    expect(parsed.problems).toEqual([])
    expect(parsed.manifest).not.toBeNull()
    const glass = parsed.manifest as ThemeManifest
    expect(auditThemeContrast(glass).passed).toBe(true)

    const sunsetRose = compileThemeCss(glass, 'dark', {
      wallpaper: 'sunset',
      accent: 'rose',
      frost: 'rich',
    })
    const sunsetBlue = compileThemeCss(glass, 'dark', {
      wallpaper: 'sunset',
      accent: 'blue',
      frost: 'rich',
    })
    expect(sunsetRose.rootTokens['--popover-bg']).toContain('color-mix(in srgb')
    expect(sunsetRose.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(sunsetRose.themeColor).not.toBe(sunsetBlue.themeColor)
    expect(sunsetRose.shellThemeColor).toMatch(/^#[0-9a-f]{6}$/)
    const resolvedPopover = resolveThemeColor(
      sunsetRose.rootTokens,
      'dark',
      '--popover-bg',
    )
    expect(resolvedPopover?.a).toBeCloseTo(0.46, 5)
  })
  it('resolves opaque hex themeColor and shellThemeColor for neutral custom accents, color-mix tints, and translucent topbars', () => {
    const defaultManifest = defaultThemeManifest()
    const neutralRoseDark = compileThemeCss(defaultManifest, 'dark', {
      accent: 'rose',
    })
    expect(neutralRoseDark.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(neutralRoseDark.themeColor).not.toBe('#252525')

    const neutralHueLight = compileThemeCss(defaultManifest, 'light', {
      accent: 'hue:145',
    })
    expect(neutralHueLight.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(neutralHueLight.themeColor).not.toBe('#ffffff')

    const subtleDark = compileThemeCss(defaultManifest, 'dark', {
      accent: 'indigo',
      surface_tint: 'subtle',
    })
    expect(subtleDark.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(subtleDark.themeColor).not.toBe('#252525')
    expect(subtleDark.shellThemeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(subtleDark.shellThemeColor).not.toBe('#171717')

    const subtleLight = compileThemeCss(defaultManifest, 'light', {
      accent: 'indigo',
      surface_tint: 'subtle',
    })
    expect(subtleLight.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(subtleLight.themeColor).not.toBe('#ffffff')

    const richLight = compileThemeCss(defaultManifest, 'light', {
      accent: 'indigo',
      surface_tint: 'rich',
    })
    expect(richLight.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(richLight.themeColor).not.toBe('#ffffff')
    expect(richLight.shellThemeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(richLight.shellThemeColor).not.toBe('#f5f5f2')

    const translucent: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.translucent-topbar',
      name: 'Translucent Topbar',
      version: '1.0.0',
      schemes: 'dark',
      variants: {
        dark: {
          tokens: {
            '--bg': '#10141c',
            '--page': '#1b2230',
            '--topbar-bg': 'rgba(30, 41, 59, 0.5)',
          },
        },
      },
    }
    const compiledTranslucent = compileThemeCss(translucent, 'dark')
    expect(compiledTranslucent.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(compiledTranslucent.shellThemeColor).toBe('#10141c')

    const modernCssColors: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.modern-colors',
      name: 'Modern Colors',
      version: '1.0.0',
      schemes: 'both',
      variants: {
        light: {
          tokens: {
            '--bg': 'hsl(210 40% 92%)',
            '--topbar-bg-opaque': 'oklch(0.95 0.03 240)',
          },
        },
        dark: {
          tokens: {
            '--bg': 'light-dark(#f0f4fa, #0f172a)',
            '--topbar-bg-opaque':
              'color-mix(in oklch, oklch(0.28 0.04 260) 80%, #0f172a)',
          },
        },
      },
    }
    const modernLight = compileThemeCss(modernCssColors, 'light')
    expect(modernLight.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(modernLight.themeColor).not.toBe('#ffffff')
    expect(modernLight.shellThemeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(modernLight.shellThemeColor).not.toBe('#f5f5f2')

    const modernDark = compileThemeCss(modernCssColors, 'dark')
    expect(modernDark.themeColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(modernDark.themeColor).not.toBe('#252525')
    expect(modernDark.shellThemeColor).toBe('#0f172a')
  })
})
