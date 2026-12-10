import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { page as browserPage, userEvent } from 'vitest/browser'
import PluginApiExplorer from './PluginApiExplorer.svelte'

/*
 * Requirements (FR-ASSISTIVE-013): inside `.settings-content` with `app.css`
 * loaded, the Automation API search input keeps a single outer border (no
 * nested inner border from `.settings-content input`), matches the height of
 * the adjacent sort select, and shows a visible focus ring on the wrapper when
 * focused via keyboard.
 */

beforeEach(async () => {
  await browserPage.viewport(1280, 800)
})

afterEach(() => {
  document.querySelector('.settings-content')?.remove()
})

describe('PluginApiExplorer search input layout and styling', () => {
  // FR-ASSISTIVE-013
  it('renders a single-bordered search field aligned with the sort select and keyboard focus ring', async () => {
    const host = document.createElement('div')
    host.className = 'settings-content'
    document.body.append(host)

    render(
      PluginApiExplorer,
      {
        pluginName: 'Healthcheck Monitor',
        backgroundAllowed: true,
        triggers: [
          {
            name: 'became_healthy',
            wit_name: 'became-healthy',
            about: 'Fires when the monitored endpoint recovers.',
            params: [{ name: 'target', type: { type: 'url' } }],
            payload: { type: 'record', fields: { ok: { type: 'boolean' } } },
          },
        ],
        functions: [
          {
            name: 'status',
            wit_name: 'status',
            kind: 'query',
            about: 'Reads the latest endpoint status.',
            params: [{ name: 'target', type: { type: 'url' } }],
            returns: { type: 'boolean' },
          },
        ],
      },
      { baseElement: host },
    )

    const input = screen.getByRole('searchbox', {
      name: 'Filter triggers, queries, and actions',
    })
    const wrap = input.closest<HTMLElement>('.api-search-wrap')
    const sortSelect = screen.getByRole('combobox', {
      name: 'Sort automation API',
    })
    if (!wrap) throw new Error('api-search-wrap missing')

    const inputStyle = getComputedStyle(input)
    expect(inputStyle.borderTopWidth).toBe('0px')
    expect(inputStyle.borderRightWidth).toBe('0px')
    expect(inputStyle.borderBottomWidth).toBe('0px')
    expect(inputStyle.borderLeftWidth).toBe('0px')
    expect(inputStyle.paddingLeft).toBe('0px')
    expect(inputStyle.paddingRight).toBe('0px')

    const wrapStyle = getComputedStyle(wrap)
    expect(wrapStyle.borderTopWidth).toBe('1px')

    const wrapRect = wrap.getBoundingClientRect()
    const selectRect = sortSelect.getBoundingClientRect()
    expect(Math.abs(wrapRect.height - selectRect.height)).toBeLessThanOrEqual(1)

    // Keyboard focus moves into the search input: wrapper gets the 2px focus
    // outline via :has(input:focus-visible), while the inner input stays bare.
    await userEvent.tab()
    await userEvent.tab()
    expect(document.activeElement).toBe(input)
    expect(getComputedStyle(input).outlineStyle).toBe('none')
    expect(getComputedStyle(wrap).outlineStyle).toBe('solid')
    expect(getComputedStyle(wrap).outlineWidth).toBe('2px')
  })
})
