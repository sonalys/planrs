import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EMBED_MAX_HEIGHT,
  EMBED_MAX_TITLE_LENGTH,
  EMBED_MIN_HEIGHT,
  embedHost,
  embedProviderLabel,
  isSameOriginUrl,
  normalizeEmbedInput,
  parseEmbedConfig,
} from './embed'

describe('embed model', () => {
  // FR-EMBED-001: reject non-https schemes, credentials, and malformed URLs
  describe('URL validation and security (FR-EMBED-001)', () => {
    it('rejects non-https schemes including http, javascript, data, blob, and file', () => {
      for (const bad of [
        'http://example.com/embed',
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
        'file:///etc/passwd',
        'ftp://example.com/file',
        'about:blank',
        'vbscript:msgbox(1)',
      ]) {
        const result = normalizeEmbedInput(bad)
        expect(result.ok, `expected "${bad}" to be rejected`).toBe(false)
      }
    })

    it('rejects URLs containing credentials or userinfo', () => {
      for (const bad of [
        'https://user:pass@example.com/widget',
        'https://user@example.com/widget',
        'https://:pass@example.com/widget',
        'https://@example.com/widget',
        'https://:@example.com/widget',
      ]) {
        const result = normalizeEmbedInput(bad)
        expect(result.ok, `expected "${bad}" to be rejected`).toBe(false)
      }
    })

    it('rejects empty, whitespace, malformed, and control-character inputs', () => {
      for (const bad of [
        '',
        '   ',
        'not a url',
        'example.com/video',
        'https://example.com/\npath',
        'java\tscript:alert(1)',
        '<div>not an iframe</div>',
      ]) {
        const result = normalizeEmbedInput(bad)
        expect(result.ok, `expected "${bad}" to be rejected`).toBe(false)
      }
    })

    it('allows @ in paths such as handle URLs without flagging credentials', () => {
      const result = normalizeEmbedInput('https://example.com/@alice/demo')
      expect(result).toEqual({
        ok: true,
        config: {
          url: 'https://example.com/@alice/demo',
          embedUrl: 'https://example.com/@alice/demo',
          provider: 'generic',
        },
      })
    })
  })

  // FR-EMBED-002: safe <iframe> snippet extraction
  describe('iframe snippet extraction (FR-EMBED-002)', () => {
    it('extracts src and optional title from pasted <iframe> snippets', () => {
      const result = normalizeEmbedInput(
        '<iframe width="560" height="315" src="https://www.youtube.com/embed/dQw4w9WgXcQ?start=42" title="Rick &amp; Roll &quot;Live&quot;" frameborder="0" allowfullscreen></iframe>',
      )
      expect(result).toEqual({
        ok: true,
        config: {
          url: 'https://www.youtube.com/embed/dQw4w9WgXcQ?start=42',
          embedUrl:
            'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=42',
          provider: 'youtube',
          title: 'Rick & Roll "Live"',
        },
      })
    })

    it('extracts src from wrapper divs and single-quoted attributes while ignoring script tags', () => {
      const result = normalizeEmbedInput(
        `<div style="position:relative;"><iframe src='https://player.vimeo.com/video/123456789?badge=0&amp;h=ab12cd' title='Demo > Preview'></iframe></div><script src="https://evil.example/xss.js"></script>`,
      )
      expect(result).toEqual({
        ok: true,
        config: {
          url: 'https://player.vimeo.com/video/123456789?badge=0&h=ab12cd',
          embedUrl: 'https://player.vimeo.com/video/123456789?h=ab12cd',
          provider: 'vimeo',
          title: 'Demo > Preview',
        },
      })
    })

    it('rejects <iframe src="javascript:alert(1)"> and other unsafe snippet schemes', () => {
      for (const bad of [
        '<iframe src="javascript:alert(1)"></iframe>',
        '<iframe src="data:text/html,<script>alert(1)</script>"></iframe>',
        '<iframe src="http://example.com/insecure"></iframe>',
        '<iframe src="https://user:pass@example.com/secret"></iframe>',
        '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
        '<iframe></iframe>',
      ]) {
        const result = normalizeEmbedInput(bad)
        expect(result.ok, `expected "${bad}" to be rejected`).toBe(false)
      }
    })

    it('ignores srcdoc when an https src is present and never includes raw HTML', () => {
      const result = normalizeEmbedInput(
        '<iframe src="https://example.com/widget" srcdoc="<script>alert(1)</script>"></iframe>',
      )
      expect(result).toEqual({
        ok: true,
        config: {
          url: 'https://example.com/widget',
          embedUrl: 'https://example.com/widget',
          provider: 'generic',
        },
      })
    })
  })

  // FR-EMBED-003: exact hostname matching and provider normalization
  describe('provider normalization and exact hostname matching (FR-EMBED-003)', () => {
    it('normalizes YouTube watch, youtu.be, shorts, and embed URLs with timestamps', () => {
      expect(
        normalizeEmbedInput(
          'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s',
        ),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s',
          embedUrl:
            'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90',
          provider: 'youtube',
        },
      })

      expect(normalizeEmbedInput('https://youtu.be/dQw4w9WgXcQ?t=90')).toEqual({
        ok: true,
        config: {
          url: 'https://youtu.be/dQw4w9WgXcQ?t=90',
          embedUrl:
            'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90',
          provider: 'youtube',
        },
      })

      expect(
        normalizeEmbedInput('https://m.youtube.com/watch?v=abc123XYZ&t=1h2m3s'),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://m.youtube.com/watch?v=abc123XYZ&t=1h2m3s',
          embedUrl:
            'https://www.youtube-nocookie.com/embed/abc123XYZ?start=3723',
          provider: 'youtube',
        },
      })

      expect(
        normalizeEmbedInput('https://www.youtube.com/shorts/shortId_12'),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://www.youtube.com/shorts/shortId_12',
          embedUrl: 'https://www.youtube-nocookie.com/embed/shortId_12',
          provider: 'youtube',
        },
      })

      expect(
        normalizeEmbedInput(
          'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=45',
        ),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=45',
          embedUrl:
            'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=45',
          provider: 'youtube',
        },
      })
    })

    it('normalizes Vimeo URLs to player.vimeo.com', () => {
      expect(normalizeEmbedInput('https://vimeo.com/123456789')).toEqual({
        ok: true,
        config: {
          url: 'https://vimeo.com/123456789',
          embedUrl: 'https://player.vimeo.com/video/123456789',
          provider: 'vimeo',
        },
      })

      expect(
        normalizeEmbedInput('https://vimeo.com/123456789/abc123def'),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://vimeo.com/123456789/abc123def',
          embedUrl: 'https://player.vimeo.com/video/123456789?h=abc123def',
          provider: 'vimeo',
        },
      })
    })

    it('normalizes Loom share and embed URLs', () => {
      expect(
        normalizeEmbedInput('https://www.loom.com/share/a1b2c3d4e5f6'),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://www.loom.com/share/a1b2c3d4e5f6',
          embedUrl: 'https://www.loom.com/embed/a1b2c3d4e5f6',
          provider: 'loom',
        },
      })

      expect(
        normalizeEmbedInput('https://loom.com/embed/a1b2c3d4e5f6'),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://loom.com/embed/a1b2c3d4e5f6',
          embedUrl: 'https://www.loom.com/embed/a1b2c3d4e5f6',
          provider: 'loom',
        },
      })
    })

    it('normalizes CodePen pen URLs to embed with default-tab=result', () => {
      expect(
        normalizeEmbedInput('https://codepen.io/alice/pen/RwXyZaB'),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://codepen.io/alice/pen/RwXyZaB',
          embedUrl: 'https://codepen.io/alice/embed/RwXyZaB?default-tab=result',
          provider: 'codepen',
        },
      })

      expect(
        normalizeEmbedInput(
          'https://codepen.io/alice/embed/RwXyZaB?default-tab=html,result',
        ),
      ).toEqual({
        ok: true,
        config: {
          url: 'https://codepen.io/alice/embed/RwXyZaB?default-tab=html,result',
          embedUrl:
            'https://codepen.io/alice/embed/RwXyZaB?default-tab=html,result',
          provider: 'codepen',
        },
      })
    })

    it('normalizes Figma file, design, proto, board, and embed URLs', () => {
      for (const kind of ['file', 'design', 'proto', 'board']) {
        const input = `https://www.figma.com/${kind}/abc123/Product-Spec`
        expect(normalizeEmbedInput(input)).toEqual({
          ok: true,
          config: {
            url: input,
            embedUrl: `https://www.figma.com/embed?embed_host=planrs&url=${encodeURIComponent(input)}`,
            provider: 'figma',
          },
        })
      }

      const wrapped =
        'https://www.figma.com/embed?embed_host=share&url=https%3A%2F%2Fwww.figma.com%2Fdesign%2Fabc123%2FSpec'
      expect(normalizeEmbedInput(wrapped)).toEqual({
        ok: true,
        config: {
          url: 'https://www.figma.com/design/abc123/Spec',
          embedUrl: `https://www.figma.com/embed?embed_host=planrs&url=${encodeURIComponent('https://www.figma.com/design/abc123/Spec')}`,
          provider: 'figma',
        },
      })

      expect(
        normalizeEmbedInput(
          'https://www.figma.com/embed?embed_host=share&url=javascript:alert(1)',
        ).ok,
      ).toBe(false)
      expect(
        normalizeEmbedInput(
          'https://www.figma.com/embed?embed_host=share&url=https://evil.example/file/123',
        ).ok,
      ).toBe(false)

      // Post-normalization length check catches encodeURIComponent expansion past 8192 chars.
      const expandedFigma = `https://www.figma.com/design/abc/${'%20'.repeat(2000)}`
      expect(expandedFigma.length).toBeLessThan(8192)
      expect(normalizeEmbedInput(expandedFigma)).toEqual({
        ok: false,
        error: 'Embed URL is too long.',
      })
    })

    it('does not treat spoofed hostnames as known providers', () => {
      for (const spoofed of [
        'https://youtube.com.evil.example/watch?v=123',
        'https://evil-youtube.com/watch?v=123',
        'https://vimeo.com.attacker.test/123456',
        'https://loom.com.attacker.test/share/abc123',
        'https://codepen.io.attacker.test/alice/pen/xyz',
        'https://figma.com.attacker.test/design/abc/Spec',
      ]) {
        const result = normalizeEmbedInput(spoofed)
        expect(result).toEqual({
          ok: true,
          config: {
            url: spoofed,
            embedUrl: spoofed,
            provider: 'generic',
          },
        })
      }
    })
  })

  // FR-EMBED-004: DR-0067 tolerant parsing of stored configs
  describe('parseEmbedConfig (FR-EMBED-004, DR-0067)', () => {
    it('parses a complete valid config and trims title', () => {
      expect(
        parseEmbedConfig({
          url: 'https://youtu.be/dQw4w9WgXcQ',
          embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
          provider: 'youtube',
          title: '  Demo video  ',
          aspectRatio: '4:3',
          height: 520,
        }),
      ).toEqual({
        url: 'https://youtu.be/dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        provider: 'youtube',
        title: 'Demo video',
        aspectRatio: '4:3',
        height: 520,
      })
    })

    it('returns undefined when url or embedUrl is invalid, non-https, or has credentials', () => {
      for (const bad of [
        null,
        undefined,
        'https://example.com',
        [],
        {},
        { url: 'http://example.com', embedUrl: 'https://example.com' },
        { url: 'https://example.com', embedUrl: 'http://example.com' },
        { url: 'javascript:alert(1)', embedUrl: 'https://example.com' },
        { url: 'https://example.com', embedUrl: 'javascript:alert(1)' },
        { url: 'https://example.com', embedUrl: 'data:text/html,hi' },
        {
          url: 'https://user:pass@example.com',
          embedUrl: 'https://example.com',
        },
        {
          url: 'https://example.com',
          embedUrl: 'https://user@example.com',
        },
      ]) {
        expect(parseEmbedConfig(bad)).toBeUndefined()
      }
    })

    it('tolerantly drops invalid optional fields without mutating stored data', () => {
      const raw = Object.freeze({
        url: 'https://example.com/a',
        embedUrl: 'https://example.com/a',
        provider: 'unknown-host',
        aspectRatio: '21:9',
        height: EMBED_MIN_HEIGHT - 1,
        title: 'x'.repeat(EMBED_MAX_TITLE_LENGTH + 1),
        extraFutureField: 42,
      })

      expect(parseEmbedConfig(raw)).toEqual({
        url: 'https://example.com/a',
        embedUrl: 'https://example.com/a',
      })

      expect(
        parseEmbedConfig({
          url: 'https://example.com/a',
          embedUrl: 'https://example.com/a',
          height: EMBED_MAX_HEIGHT + 1,
          title: '   ',
        }),
      ).toEqual({
        url: 'https://example.com/a',
        embedUrl: 'https://example.com/a',
      })

      expect(
        parseEmbedConfig({
          url: 'https://example.com/a',
          embedUrl: 'https://example.com/a',
          height: Number.NaN,
        }),
      ).toEqual({
        url: 'https://example.com/a',
        embedUrl: 'https://example.com/a',
      })
    })

    it('accepts height and title at exact boundary values', () => {
      const maxTitle = 'a'.repeat(EMBED_MAX_TITLE_LENGTH)
      expect(
        parseEmbedConfig({
          url: 'https://example.com/a',
          embedUrl: 'https://example.com/a',
          height: EMBED_MIN_HEIGHT,
          title: maxTitle,
        }),
      ).toEqual({
        url: 'https://example.com/a',
        embedUrl: 'https://example.com/a',
        height: EMBED_MIN_HEIGHT,
        title: maxTitle,
      })

      expect(
        parseEmbedConfig({
          url: 'https://example.com/a',
          embedUrl: 'https://example.com/a',
          height: EMBED_MAX_HEIGHT,
        }),
      ).toEqual({
        url: 'https://example.com/a',
        embedUrl: 'https://example.com/a',
        height: EMBED_MAX_HEIGHT,
      })
    })
  })

  // FR-EMBED-013: same-origin detection using Origin API with URL fallback
  describe('isSameOriginUrl (FR-EMBED-013)', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('matches exact scheme, host, and port while rejecting subdomains, spoofs, and opaque origins', () => {
      expect(
        isSameOriginUrl(
          'https://planrs.example/pages/123',
          'https://planrs.example',
        ),
      ).toBe(true)
      expect(
        isSameOriginUrl(
          'https://planrs.example:443/pages/123',
          'https://planrs.example',
        ),
      ).toBe(true)

      for (const other of [
        'https://sub.planrs.example/pages/123',
        'http://planrs.example/pages/123',
        'https://planrs.example:8443/pages/123',
        'https://planrs.example.evil.test/pages/123',
        'data:text/html,hello',
        'not-a-url',
      ]) {
        expect(
          isSameOriginUrl(other, 'https://planrs.example'),
          `expected "${other}" not to match host origin`,
        ).toBe(false)
      }

      expect(isSameOriginUrl('https://planrs.example/a', 'null')).toBe(false)
      expect(isSameOriginUrl('https://planrs.example/a', '')).toBe(false)
    })

    it('uses Origin.from(...).isSameOrigin(...) when available in the runtime', () => {
      const isSameOrigin = vi.fn(() => true)
      const from = vi.fn(() => ({ isSameOrigin }))
      vi.stubGlobal('Origin', { from })

      expect(
        isSameOriginUrl(
          'https://planrs.example/doc',
          'https://planrs.example',
        ),
      ).toBe(true)
      expect(from).toHaveBeenCalledWith('https://planrs.example/doc')
      expect(from).toHaveBeenCalledWith('https://planrs.example')
      expect(isSameOrigin).toHaveBeenCalledTimes(1)
    })
  })

  describe('embedHost and embedProviderLabel', () => {
    it('strips leading www. from hostnames and falls back gracefully', () => {
      expect(embedHost('https://www.youtube.com/watch?v=123')).toBe(
        'youtube.com',
      )
      expect(embedHost('https://player.vimeo.com/video/123')).toBe(
        'player.vimeo.com',
      )
      expect(embedHost('not-a-url')).toBe('not-a-url')
    })

    it('returns readable labels for all providers', () => {
      expect(embedProviderLabel('youtube')).toBe('YouTube')
      expect(embedProviderLabel('vimeo')).toBe('Vimeo')
      expect(embedProviderLabel('loom')).toBe('Loom')
      expect(embedProviderLabel('codepen')).toBe('CodePen')
      expect(embedProviderLabel('figma')).toBe('Figma')
      expect(embedProviderLabel('generic')).toBe('Embed')
      expect(embedProviderLabel(undefined)).toBe('Embed')
    })
  })
})
