import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EmbedBlockConfig } from '@/lib/models/page/embed'
import EmbedBlock from './EmbedBlock.svelte'

const YOUTUBE_EMBED: EmbedBlockConfig = {
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90',
  embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90',
  provider: 'youtube',
  title: 'Architecture Walkthrough',
}

describe('EmbedBlock', () => {
  // FR-EMBED-005: setup form, validation error, aria-describedby, IME-safe Enter
  describe('setup form (FR-EMBED-005)', () => {
    it('shows labeled setup form for writers when unconfigured and submits normalized URL', async () => {
      const onChange = vi.fn()
      render(EmbedBlock, {
        embed: null,
        canWrite: true,
        onChange,
      })

      const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      const titleInput = screen.getByLabelText(/title/i)
      expect(urlInput.getAttribute('aria-invalid')).toBe('false')
      expect(screen.getByRole('alert').textContent?.trim()).toBe('')

      await fireEvent.input(urlInput, {
        target: { value: 'https://youtu.be/dQw4w9WgXcQ?t=1m30s' },
      })
      await fireEvent.input(titleInput, {
        target: { value: 'Demo Clip' },
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Embed' }))

      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith({
        url: 'https://youtu.be/dQw4w9WgXcQ?t=1m30s',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90',
        provider: 'youtube',
        title: 'Demo Clip',
      })
    })

    it('extracts src and title from a pasted <iframe> snippet without DOM injection', async () => {
      const onChange = vi.fn()
      render(EmbedBlock, {
        embed: undefined,
        canWrite: true,
        onChange,
      })

      const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      await fireEvent.input(urlInput, {
        target: {
          value:
            '<iframe src="https://www.loom.com/share/abc123def456" title="Sprint Demo"></iframe>',
        },
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Embed' }))

      expect(onChange).toHaveBeenCalledWith({
        url: 'https://www.loom.com/share/abc123def456',
        embedUrl: 'https://www.loom.com/embed/abc123def456',
        provider: 'loom',
        title: 'Sprint Demo',
      })
    })

    it('shows inline role="alert" linked via aria-describedby on invalid URL and clears on input', async () => {
      const onChange = vi.fn()
      render(EmbedBlock, {
        embed: null,
        canWrite: true,
        onChange,
      })

      const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      const initialDescribedBy = urlInput.getAttribute('aria-describedby') ?? ''
      expect(initialDescribedBy).not.toContain('error')

      for (const bad of [
        'http://example.com/insecure',
        'javascript:alert(1)',
        '<iframe src="javascript:alert(1)"></iframe>',
        'https://user:pass@example.com/private',
      ]) {
        await fireEvent.input(urlInput, { target: { value: bad } })
        await fireEvent.click(screen.getByRole('button', { name: 'Embed' }))

        const alert = screen.getByRole('alert')
        expect(alert.textContent).toBeTruthy()
        expect(urlInput.getAttribute('aria-invalid')).toBe('true')
        expect(urlInput.getAttribute('aria-describedby')).toContain(alert.id)
        expect(document.activeElement).toBe(urlInput)
      }

      expect(onChange).not.toHaveBeenCalled()

      await fireEvent.input(urlInput, {
        target: { value: 'https://example.com/valid' },
      })
      expect(screen.getByRole('alert').textContent?.trim()).toBe('')
      expect(urlInput.getAttribute('aria-invalid')).toBe('false')
    })

    it('ignores implicit empty-form submits (even with Chromium default submitter) on an untouched setup form while validating explicit Embed clicks and post-input Enter', async () => {
      const onChange = vi.fn()
      const { container } = render(EmbedBlock, {
        embed: null,
        canWrite: true,
        onChange,
      })

      const form = container.querySelector('form')
      const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      const submitBtn = screen.getByRole('button', { name: 'Embed' })
      expect(form).not.toBeNull()

      // Trailing or repeated Enter / implicit form submit on an untouched
      // empty setup form stays quiet (zero premature validation error), even
      // when the browser populates `event.submitter` with the default submit
      // button without that button ever being clicked.
      if (form) {
        await fireEvent.submit(form)
        const implicitSubmit = new Event('submit', {
          bubbles: true,
          cancelable: true,
        })
        Object.defineProperty(implicitSubmit, 'submitter', { value: submitBtn })
        await fireEvent(form, implicitSubmit)
      }
      await fireEvent.keyDown(urlInput, { key: 'Enter' })
      expect(urlInput.getAttribute('aria-invalid')).toBe('false')
      expect(screen.getByRole('alert').textContent?.trim()).toBe('')
      expect(onChange).not.toHaveBeenCalled()

      // Explicit click on the Embed submit button validates immediately even
      // when untouched and empty.
      await fireEvent.click(submitBtn)
      expect(urlInput.getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByRole('alert').textContent?.trim()).toBeTruthy()
      expect(onChange).not.toHaveBeenCalled()

      // Once the user has interacted (typed then cleared), Enter validates too.
      await fireEvent.input(urlInput, { target: { value: 'a' } })
      await fireEvent.input(urlInput, { target: { value: '' } })
      await fireEvent.keyDown(urlInput, { key: 'Enter' })
      expect(urlInput.getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByRole('alert').textContent?.trim()).toBeTruthy()
    })

    it('validates immediately on explicit Embed click and submits immediately on typed Enter at 0ms', async () => {
      vi.useFakeTimers()
      try {
        const onChange = vi.fn()
        render(EmbedBlock, {
          embed: null,
          canWrite: true,
          onChange,
        })

        const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)

        // Explicit click on Embed validates immediately even at 0ms.
        await fireEvent.click(screen.getByRole('button', { name: 'Embed' }))
        expect(urlInput.getAttribute('aria-invalid')).toBe('true')
        expect(screen.getByRole('alert').textContent?.trim()).toBeTruthy()
        expect(onChange).not.toHaveBeenCalled()

        // Typing a valid URL and pressing Enter submits immediately even during grace window.
        await fireEvent.input(urlInput, {
          target: { value: 'https://vimeo.com/987654321' },
        })
        await fireEvent.keyDown(urlInput, { key: 'Enter' })
        expect(onChange).toHaveBeenCalledTimes(1)
        expect(onChange).toHaveBeenCalledWith({
          url: 'https://vimeo.com/987654321',
          embedUrl: 'https://player.vimeo.com/video/987654321',
          provider: 'vimeo',
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('blocks Enter submission during IME composition (isComposing and keyCode 229)', async () => {
      const onChange = vi.fn()
      render(EmbedBlock, {
        embed: null,
        canWrite: true,
        onChange,
      })

      const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      await fireEvent.input(urlInput, {
        target: { value: 'https://vimeo.com/123456789' },
      })

      await fireEvent.keyDown(urlInput, { key: 'Enter', isComposing: true })
      expect(onChange).not.toHaveBeenCalled()

      await fireEvent.keyDown(urlInput, { key: 'Enter', keyCode: 229 })
      expect(onChange).not.toHaveBeenCalled()

      await fireEvent.keyDown(urlInput, { key: 'Enter', isComposing: false })
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith({
        url: 'https://vimeo.com/123456789',
        embedUrl: 'https://player.vimeo.com/video/123456789',
        provider: 'vimeo',
      })
    })
  })

  // FR-EMBED-006, FR-EMBED-007: online sandboxed iframe and compact header
  describe('online rendering and security attributes (FR-EMBED-006, FR-EMBED-007)', () => {
    it('renders a strictly sandboxed iframe and compact header with Open original link', () => {
      const { container } = render(EmbedBlock, {
        embed: YOUTUBE_EMBED,
        canWrite: false,
        networkOnline: true,
      })

      const card = container.querySelector('article.embed-card')
      expect(card).not.toBeNull()
      expect(card?.getAttribute('data-provider')).toBe('youtube')

      expect(screen.getByText('YouTube')).toBeTruthy()
      expect(screen.getByText('Architecture Walkthrough')).toBeTruthy()
      expect(screen.queryByText('youtube.com')).toBeNull()

      const openLink = screen.getByRole('link', {
        name: /open original: architecture walkthrough/i,
      })
      expect(openLink.classList.contains('icon-button')).toBe(true)
      expect(openLink.classList.contains('borderless')).toBe(true)
      expect(openLink.getAttribute('href')).toBe(YOUTUBE_EMBED.url)
      expect(openLink.getAttribute('target')).toBe('_blank')
      expect(openLink.getAttribute('rel')).toBe('noopener noreferrer')
      expect(openLink.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(openLink.getAttribute('title')).toBe('Open original')
      expect(openLink.textContent?.trim()).toBe('')
      expect(openLink.querySelector('svg')).not.toBeNull()

      const iframe = container.querySelector('iframe')
      expect(iframe).not.toBeNull()
      expect(iframe?.getAttribute('src')).toBe(YOUTUBE_EMBED.embedUrl)
      expect(iframe?.getAttribute('title')).toBe('Architecture Walkthrough')
      expect(iframe?.getAttribute('sandbox')).toBe(
        'allow-scripts allow-same-origin allow-presentation allow-popups',
      )
      expect(iframe?.getAttribute('referrerpolicy')).toBe(
        'strict-origin-when-cross-origin',
      )
      expect(iframe?.getAttribute('loading')).toBe('lazy')
      expect(iframe?.getAttribute('allow')).toBe(
        'fullscreen; picture-in-picture',
      )
      expect(iframe?.getAttribute('scrolling')).toBeNull()
      expect(iframe?.getAttribute('srcdoc')).toBeNull()
    })

    it('deduplicates untitled known providers and generic hosts in the header', () => {
      const { unmount } = render(EmbedBlock, {
        embed: {
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
          provider: 'youtube',
        },
        networkOnline: true,
      })

      expect(screen.getByText('YouTube')).toBeTruthy()
      expect(screen.queryByText('youtube.com')).toBeNull()
      expect(
        screen.getByRole('link', { name: 'Open original: YouTube' }),
      ).toBeTruthy()
      unmount()

      render(EmbedBlock, {
        embed: {
          url: 'https://example.com/embed/demo',
          embedUrl: 'https://example.com/embed/demo',
          provider: 'generic',
        },
        networkOnline: true,
      })
      expect(screen.getByText('example.com')).toBeTruthy()
      expect(screen.queryByText('Embed')).toBeNull()
      expect(
        screen.getByRole('link', { name: 'Open original: example.com' }),
      ).toBeTruthy()
    })

    it('synthesizes a descriptive iframe title from provider and host when untitled', () => {
      const { container } = render(EmbedBlock, {
        embed: {
          url: 'https://codepen.io/alice/pen/RwXyZaB',
          embedUrl: 'https://codepen.io/alice/embed/RwXyZaB?default-tab=result',
          provider: 'codepen',
        },
        networkOnline: true,
      })

      const iframe = container.querySelector('iframe')
      expect(iframe?.getAttribute('title')).toBe('CodePen embed (codepen.io)')
    })

    it('never renders an iframe or link when stored embed data contains an unsafe URL', () => {
      const { container } = render(EmbedBlock, {
        embed: {
          url: 'javascript:alert(1)',
          embedUrl: 'javascript:alert(1)',
          provider: 'generic',
        },
        canWrite: false,
        networkOnline: true,
      })

      expect(container.querySelector('iframe')).toBeNull()
      expect(container.querySelector('a')).toBeNull()
      expect(screen.getByText('Embed unavailable')).toBeTruthy()
    })
  })

  // FR-EMBED-013: same-origin embed rejection on submit and render
  describe('same-origin protection (FR-EMBED-013)', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('rejects submitting a same-origin URL with an inline alert', async () => {
      vi.stubGlobal('location', { origin: 'https://planrs.example' })
      const onChange = vi.fn()
      render(EmbedBlock, {
        embed: null,
        canWrite: true,
        onChange,
      })

      const urlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      await fireEvent.input(urlInput, {
        target: { value: 'https://planrs.example/workspace/secret' },
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Embed' }))

      expect(onChange).not.toHaveBeenCalled()
      expect(urlInput.getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByRole('alert').textContent?.trim()).toBe(
        'Cannot embed pages from this site.',
      )
      expect(document.activeElement).toBe(urlInput)
    })

    it('refuses to mount an iframe for a stored same-origin embed while keeping the Open original link', () => {
      vi.stubGlobal('location', { origin: 'https://planrs.example' })
      const { container } = render(EmbedBlock, {
        embed: {
          url: 'https://planrs.example/doc/42',
          embedUrl: 'https://planrs.example/doc/42',
          provider: 'generic',
          title: 'Internal Page',
        },
        canWrite: false,
        networkOnline: true,
      })

      expect(container.querySelector('iframe')).toBeNull()
      expect(
        screen.getByText('Embedding pages from this site is not allowed.'),
      ).toBeTruthy()
      const openLink = screen.getByRole('link', {
        name: /open original: internal page/i,
      })
      expect(openLink.getAttribute('href')).toBe('https://planrs.example/doc/42')
    })
  })

  // FR-EMBED-008: aspect ratio selector and custom height
  describe('aspect ratio and height controls (FR-EMBED-008)', () => {
    it('lets writers switch aspect ratios and configure custom height for auto', async () => {
      const onChange = vi.fn()
      const { container, rerender } = render(EmbedBlock, {
        embed: YOUTUBE_EMBED,
        canWrite: true,
        networkOnline: true,
        onChange,
      })

      const ratio16x9 = screen.getByRole('button', { name: '16:9' })
      const ratio4x3 = screen.getByRole('button', { name: '4:3' })
      const ratioAuto = screen.getByRole('button', { name: 'Auto' })

      expect(ratio16x9.getAttribute('aria-pressed')).toBe('true')
      expect(ratio4x3.getAttribute('aria-pressed')).toBe('false')

      // Selecting already active ratio emits nothing.
      await fireEvent.click(ratio16x9)
      expect(onChange).not.toHaveBeenCalled()

      await fireEvent.click(ratio4x3)
      expect(onChange).toHaveBeenCalledWith({
        ...YOUTUBE_EMBED,
        aspectRatio: '4:3',
      })

      await fireEvent.click(ratioAuto)
      expect(onChange).toHaveBeenLastCalledWith({
        ...YOUTUBE_EMBED,
        aspectRatio: 'auto',
        height: 420,
      })

      await rerender({
        embed: { ...YOUTUBE_EMBED, aspectRatio: 'auto', height: 420 },
        canWrite: true,
        networkOnline: true,
        onChange,
      })

      const frame = container.querySelector('.embed-frame')
      expect(frame?.getAttribute('data-ratio')).toBe('auto')
      expect(frame?.getAttribute('style')).toContain('height: 420px')

      const heightInput = screen.getByLabelText(/height/i)
      await fireEvent.change(heightInput, { target: { value: '600' } })
      expect(onChange).toHaveBeenLastCalledWith({
        ...YOUTUBE_EMBED,
        aspectRatio: 'auto',
        height: 600,
      })

      // Out-of-range height clamps to 160..900.
      await fireEvent.change(heightInput, { target: { value: '1200' } })
      expect(onChange).toHaveBeenLastCalledWith({
        ...YOUTUBE_EMBED,
        aspectRatio: 'auto',
        height: 900,
      })
    })
  })

  // FR-EMBED-009: inline edit and cancel flow
  describe('inline edit mode (FR-EMBED-009)', () => {
    it('prefills current URL and title, preserves aspect ratio on save, and cancels cleanly', async () => {
      const onChange = vi.fn()
      const configured: EmbedBlockConfig = {
        ...YOUTUBE_EMBED,
        aspectRatio: '1:1',
        height: 500,
      }

      render(EmbedBlock, {
        embed: configured,
        canWrite: true,
        networkOnline: true,
        onChange,
      })

      await fireEvent.click(
        screen.getByRole('button', {
          name: /edit embed: architecture walkthrough/i,
        }),
      )

      const urlInput = screen.getByLabelText(
        /embed url or iframe snippet/i,
      ) as HTMLInputElement
      const titleInput = screen.getByLabelText(/title/i) as HTMLInputElement
      expect(urlInput.value).toBe(configured.url)
      expect(titleInput.value).toBe(configured.title)

      // Cancel leaves block untouched and restores focus to Edit button.
      await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.getByText('Architecture Walkthrough')).toBeTruthy()
      expect(document.activeElement).toBe(
        screen.getByRole('button', {
          name: /edit embed: architecture walkthrough/i,
        }),
      )

      // IME-composing Escape is ignored; normal Escape cancels, stops propagation, and restores focus.
      await fireEvent.click(
        screen.getByRole('button', {
          name: /edit embed: architecture walkthrough/i,
        }),
      )
      const editUrlInput = screen.getByLabelText(/embed url or iframe snippet/i)
      await fireEvent.keyDown(editUrlInput, {
        key: 'Escape',
        isComposing: true,
      })
      expect(screen.getByLabelText(/embed url or iframe snippet/i)).toBeTruthy()
      await fireEvent.keyDown(editUrlInput, {
        key: 'Escape',
        keyCode: 229,
      })
      expect(screen.getByLabelText(/embed url or iframe snippet/i)).toBeTruthy()

      const parentEscape = vi.fn()
      document.addEventListener('keydown', parentEscape)
      await fireEvent.keyDown(editUrlInput, { key: 'Escape' })
      document.removeEventListener('keydown', parentEscape)
      expect(parentEscape).not.toHaveBeenCalled()
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.getByText('Architecture Walkthrough')).toBeTruthy()
      expect(document.activeElement).toBe(
        screen.getByRole('button', {
          name: /edit embed: architecture walkthrough/i,
        }),
      )

      // Re-open and save an updated Figma embed while keeping aspectRatio/height.
      await fireEvent.click(
        screen.getByRole('button', {
          name: /edit embed: architecture walkthrough/i,
        }),
      )
      await fireEvent.input(
        screen.getByLabelText(/embed url or iframe snippet/i),
        {
          target: { value: 'https://www.figma.com/design/abc123/Wireframes' },
        },
      )
      await fireEvent.input(screen.getByLabelText(/title/i), {
        target: { value: 'Wireframes' },
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Save embed' }))

      expect(onChange).toHaveBeenCalledWith({
        url: 'https://www.figma.com/design/abc123/Wireframes',
        embedUrl: `https://www.figma.com/embed?embed_host=planrs&url=${encodeURIComponent('https://www.figma.com/design/abc123/Wireframes')}`,
        provider: 'figma',
        title: 'Wireframes',
        aspectRatio: '1:1',
        height: 500,
      })
      expect(document.activeElement).toBe(
        screen.getByRole('button', {
          name: /edit embed: architecture walkthrough/i,
        }),
      )
    })
  })

  // FR-EMBED-010: offline fallback with zero iframes in DOM
  describe('offline fallback (FR-EMBED-010)', () => {
    it('renders zero iframes, deduplicated offline notice, and header metadata with Open original link', () => {
      const { container } = render(EmbedBlock, {
        embed: YOUTUBE_EMBED,
        canWrite: false,
        networkOnline: false,
      })

      expect(container.querySelector('iframe')).toBeNull()
      expect(
        screen.getByText('Embedded content requires an internet connection.'),
      ).toBeTruthy()
      expect(container.querySelector('.embed-offline-icon svg')).not.toBeNull()
      expect(screen.getByText('YouTube')).toBeTruthy()
      expect(screen.getByText('Architecture Walkthrough')).toBeTruthy()
      expect(screen.queryByText('youtube.com')).toBeNull()
      expect(container.querySelector('.embed-offline-meta')).toBeNull()
      expect(container.querySelector('.embed-offline-link')).toBeNull()

      const openLink = screen.getByRole('link', {
        name: /open original: architecture walkthrough/i,
      })
      expect(openLink.classList.contains('icon-button')).toBe(true)
      expect(openLink.classList.contains('borderless')).toBe(true)
      expect(openLink.getAttribute('href')).toBe(YOUTUBE_EMBED.url)
      expect(openLink.getAttribute('rel')).toBe('noopener noreferrer')
      expect(openLink.getAttribute('target')).toBe('_blank')
      expect(openLink.getAttribute('title')).toBe('Open original')
      expect(openLink.textContent?.trim()).toBe('')
    })
  })

  // FR-EMBED-011: read-only viewer behavior
  describe('read-only viewer behavior (FR-EMBED-011)', () => {
    it('hides all aspect-ratio, height, and edit controls for readers', () => {
      render(EmbedBlock, {
        embed: { ...YOUTUBE_EMBED, aspectRatio: 'auto', height: 480 },
        canWrite: false,
        networkOnline: true,
      })

      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.queryByRole('spinbutton')).toBeNull()
      expect(
        screen.getByRole('link', {
          name: /open original: architecture walkthrough/i,
        }),
      ).toBeTruthy()
    })

    it('shows unavailable placeholder instead of setup form when unconfigured for a reader', () => {
      const { container } = render(EmbedBlock, {
        embed: null,
        canWrite: false,
        networkOnline: true,
      })

      expect(screen.getByText('Embed unavailable')).toBeTruthy()
      expect(container.querySelector('form')).toBeNull()
      expect(container.querySelector('iframe')).toBeNull()
      expect(screen.queryByRole('button')).toBeNull()
    })
  })

  // FR-EMBED-014: shared borderless neutral `.icon-button` chrome and shared icons
  describe('neutral shared header actions (FR-EMBED-014)', () => {
    it('reuses shared .icon-button.borderless and shared pencil/external-link icons with zero-specificity prose link defaults', () => {
      render(EmbedBlock, {
        embed: YOUTUBE_EMBED,
        canWrite: true,
        networkOnline: true,
      })

      const editBtn = screen.getByRole('button', {
        name: /edit embed: architecture walkthrough/i,
      })
      const openLink = screen.getByRole('link', {
        name: /open original: architecture walkthrough/i,
      })

      expect(editBtn.classList.contains('icon-button')).toBe(true)
      expect(editBtn.classList.contains('borderless')).toBe(true)
      expect(editBtn.classList.contains('embed-icon-btn')).toBe(true)
      expect(editBtn.querySelector('svg.pencil-icon')).not.toBeNull()

      expect(openLink.classList.contains('icon-button')).toBe(true)
      expect(openLink.classList.contains('borderless')).toBe(true)
      expect(openLink.classList.contains('embed-icon-btn')).toBe(true)
      expect(openLink.querySelector('svg')).not.toBeNull()

      const shellCss = readFileSync(
        resolve(import.meta.dirname, '../../../styles/shell.css'),
        'utf8',
      )
      const editorCss = readFileSync(
        resolve(import.meta.dirname, '../../../styles/editor.css'),
        'utf8',
      )
      expect(shellCss).toContain('.icon-button {')
      expect(shellCss).toContain('text-decoration: none;')
      expect(shellCss).toContain('a.icon-button {')
      expect(editorCss).toContain(':where(.rich-text-content) a {')
      expect(editorCss).toContain(':where(.rich-text-content) a:hover {')
    })
  })
})
