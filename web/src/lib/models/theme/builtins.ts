import { resolveThemeTokens } from './compiler'
import { resolveStaticColorMixTokens } from './contrast'
import type {
  ThemeManifest,
  ThemeOptionValues,
  ThemePreview,
  ThemePreviewSwatches,
  ThemeScheme,
} from './schema'

export const DEFAULT_THEME_ID = 'builtin.default'

export const DEFAULT_LIGHT_TOKENS: Readonly<Record<string, string>> = {
  '--bg': '#f5f5f2',
  '--sidebar': '#f7f7f5',
  '--page': '#ffffff',
  '--surface': '#fafaf8',
  '--code': '#efefec',
  '--text': '#37352f',
  '--muted': '#676662',
  '--on-text': '#ffffff',
  '--border': '#e5e5e1',
  '--border-strong': '#c8c8c3',
  '--accent': '#1a6fc7',
  '--on-accent': '#ffffff',
  '--accent-soft': 'rgba(26, 111, 199, 0.1)',
  '--hover': 'rgba(55, 53, 47, 0.06)',
  '--shell-bg': '#f5f5f2',
  '--shell-padding': '0px',
  '--shell-gap': '0px',
  '--shell-pane-radius': '0px',
  '--sidebar-bg': '#f7f7f5',
  '--sidebar-bg-opaque': '#f7f7f5',
  '--sidebar-border': '#e5e5e1',
  '--sidebar-backdrop': 'none',
  '--sidebar-shadow': 'none',
  '--topbar-bg': '#ffffff',
  '--topbar-bg-opaque': '#ffffff',
  '--topbar-border': '#e5e5e1',
  '--topbar-backdrop': 'none',
  '--topbar-shadow': 'none',
  '--main-bg': '#ffffff',
  '--main-bg-opaque': '#ffffff',
  '--main-border': 'transparent',
  '--main-backdrop': 'none',
  '--main-shadow': 'none',
  '--card-bg': '#fafaf8',
  '--card-bg-opaque': '#fafaf8',
  '--card-border': '#e5e5e1',
  '--card-backdrop': 'none',
  '--card-shadow': 'none',
  '--popover-bg': '#ffffff',
  '--popover-bg-opaque': '#ffffff',
  '--popover-border': '#e5e5e1',
  '--popover-backdrop': 'none',
  '--dialog-bg': '#ffffff',
  '--dialog-bg-opaque': '#ffffff',
  '--dialog-border': '#e5e5e1',
  '--dialog-backdrop': 'none',
  '--radius-control': '5px',
  '--radius-card': '12px',
  '--radius-dialog': '12px',
}

export const DEFAULT_DARK_TOKENS: Readonly<Record<string, string>> = {
  '--bg': '#171717',
  '--sidebar': '#1d1d1d',
  '--page': '#252525',
  '--surface': '#2b2b29',
  '--code': '#2f2f2d',
  '--text': '#e9e9e7',
  '--muted': '#a1a19e',
  '--on-text': '#171717',
  '--border': '#363633',
  '--border-strong': '#52524e',
  '--accent': '#6ea8ff',
  '--on-accent': '#0b1f3a',
  '--accent-soft': 'rgba(110, 168, 255, 0.14)',
  '--hover': 'rgba(255, 255, 255, 0.06)',
  '--shell-bg': '#171717',
  '--shell-padding': '0px',
  '--shell-gap': '0px',
  '--shell-pane-radius': '0px',
  '--sidebar-bg': '#1d1d1d',
  '--sidebar-bg-opaque': '#1d1d1d',
  '--sidebar-border': '#363633',
  '--sidebar-backdrop': 'none',
  '--sidebar-shadow': 'none',
  '--topbar-bg': '#252525',
  '--topbar-bg-opaque': '#252525',
  '--topbar-border': '#363633',
  '--topbar-backdrop': 'none',
  '--topbar-shadow': 'none',
  '--main-bg': '#252525',
  '--main-bg-opaque': '#252525',
  '--main-border': 'transparent',
  '--main-backdrop': 'none',
  '--main-shadow': 'none',
  '--card-bg': '#2b2b29',
  '--card-bg-opaque': '#2b2b29',
  '--card-border': '#363633',
  '--card-backdrop': 'none',
  '--card-shadow': 'none',
  '--popover-bg': '#252525',
  '--popover-bg-opaque': '#252525',
  '--popover-border': '#363633',
  '--popover-backdrop': 'none',
  '--dialog-bg': '#252525',
  '--dialog-bg-opaque': '#252525',
  '--dialog-border': '#363633',
  '--dialog-backdrop': 'none',
  '--radius-control': '5px',
  '--radius-card': '12px',
  '--radius-dialog': '12px',
}

export const DEFAULT_THEME_MANIFEST: ThemeManifest = {
  schema: 'planrs:theme@1',
  id: DEFAULT_THEME_ID,
  name: 'Default',
  version: '1.0.0',
  summary: "planrs's crisp built-in Light and Dark appearance.",
  publisher: 'planrs',
  license: 'MIT',
  schemes: 'both',
  tags: ['default', 'built-in'],
  variants: {
    light: { tokens: { ...DEFAULT_LIGHT_TOKENS } },
    dark: { tokens: { ...DEFAULT_DARK_TOKENS } },
  },
  options: [
    {
      key: 'accent',
      label: 'Accent color',
      help: 'Pick a preset tint or dial any hue angle for buttons, active states, and focus rings.',
      kind: 'hue',
      default: 'blue',
      choices: [
        { value: 'blue', label: 'Blue', swatch: '#1a6fc7' },
        {
          value: 'indigo',
          label: 'Indigo',
          swatch: '#4f46e5',
          light_tokens: {
            '--accent': '#4338ca',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(67, 56, 202, 0.11)',
            '--btn-primary-bg': '#4338ca',
            '--btn-primary-border': '#4338ca',
            '--focus-ring-color': '#4338ca',
            '--canvas-chip': 'rgba(67, 56, 202, 0.12)',
          },
          dark_tokens: {
            '--accent': '#818cf8',
            '--on-accent': '#11103a',
            '--accent-soft': 'rgba(129, 140, 248, 0.18)',
            '--btn-primary-bg': '#818cf8',
            '--btn-primary-border': '#818cf8',
            '--focus-ring-color': '#818cf8',
            '--canvas-chip': 'rgba(129, 140, 248, 0.2)',
          },
        },
        {
          value: 'violet',
          label: 'Violet',
          swatch: '#7c3aed',
          light_tokens: {
            '--accent': '#6d28d9',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(109, 40, 217, 0.11)',
            '--btn-primary-bg': '#6d28d9',
            '--btn-primary-border': '#6d28d9',
            '--focus-ring-color': '#6d28d9',
            '--canvas-chip': 'rgba(109, 40, 217, 0.12)',
          },
          dark_tokens: {
            '--accent': '#a78bfa',
            '--on-accent': '#1a0e3d',
            '--accent-soft': 'rgba(167, 139, 250, 0.18)',
            '--btn-primary-bg': '#a78bfa',
            '--btn-primary-border': '#a78bfa',
            '--focus-ring-color': '#a78bfa',
            '--canvas-chip': 'rgba(167, 139, 250, 0.2)',
          },
        },
        {
          value: 'rose',
          label: 'Rose',
          swatch: '#e11d48',
          light_tokens: {
            '--accent': '#be123c',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(190, 18, 60, 0.11)',
            '--btn-primary-bg': '#be123c',
            '--btn-primary-border': '#be123c',
            '--focus-ring-color': '#be123c',
            '--canvas-chip': 'rgba(190, 18, 60, 0.12)',
          },
          dark_tokens: {
            '--accent': '#fb7185',
            '--on-accent': '#360711',
            '--accent-soft': 'rgba(251, 113, 133, 0.18)',
            '--btn-primary-bg': '#fb7185',
            '--btn-primary-border': '#fb7185',
            '--focus-ring-color': '#fb7185',
            '--canvas-chip': 'rgba(251, 113, 133, 0.2)',
          },
        },
        {
          value: 'amber',
          label: 'Amber',
          swatch: '#d97706',
          light_tokens: {
            '--accent': '#b45309',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(180, 83, 9, 0.12)',
            '--btn-primary-bg': '#b45309',
            '--btn-primary-border': '#b45309',
            '--focus-ring-color': '#b45309',
            '--canvas-chip': 'rgba(180, 83, 9, 0.12)',
          },
          dark_tokens: {
            '--accent': '#fbbf24',
            '--on-accent': '#2b1602',
            '--accent-soft': 'rgba(251, 191, 36, 0.18)',
            '--btn-primary-bg': '#fbbf24',
            '--btn-primary-border': '#fbbf24',
            '--focus-ring-color': '#fbbf24',
            '--canvas-chip': 'rgba(251, 191, 36, 0.2)',
          },
        },
        {
          value: 'emerald',
          label: 'Emerald',
          swatch: '#059669',
          light_tokens: {
            '--accent': '#047857',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(4, 120, 87, 0.11)',
            '--btn-primary-bg': '#047857',
            '--btn-primary-border': '#047857',
            '--focus-ring-color': '#047857',
            '--canvas-chip': 'rgba(4, 120, 87, 0.12)',
          },
          dark_tokens: {
            '--accent': '#34d399',
            '--on-accent': '#03261b',
            '--accent-soft': 'rgba(52, 211, 153, 0.18)',
            '--btn-primary-bg': '#34d399',
            '--btn-primary-border': '#34d399',
            '--focus-ring-color': '#34d399',
            '--canvas-chip': 'rgba(52, 211, 153, 0.2)',
          },
        },
        {
          value: 'teal',
          label: 'Teal',
          swatch: '#0d9488',
          light_tokens: {
            '--accent': '#0f766e',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(15, 118, 110, 0.11)',
            '--btn-primary-bg': '#0f766e',
            '--btn-primary-border': '#0f766e',
            '--focus-ring-color': '#0f766e',
            '--canvas-chip': 'rgba(15, 118, 110, 0.12)',
          },
          dark_tokens: {
            '--accent': '#2dd4bf',
            '--on-accent': '#042623',
            '--accent-soft': 'rgba(45, 212, 191, 0.18)',
            '--btn-primary-bg': '#2dd4bf',
            '--btn-primary-border': '#2dd4bf',
            '--focus-ring-color': '#2dd4bf',
            '--canvas-chip': 'rgba(45, 212, 191, 0.2)',
          },
        },
        {
          value: 'slate',
          label: 'Slate',
          swatch: '#475569',
          light_tokens: {
            '--accent': '#334155',
            '--on-accent': '#ffffff',
            '--accent-soft': 'rgba(51, 65, 85, 0.12)',
            '--btn-primary-bg': '#334155',
            '--btn-primary-border': '#334155',
            '--focus-ring-color': '#334155',
            '--canvas-chip': 'rgba(51, 65, 85, 0.12)',
          },
          dark_tokens: {
            '--accent': '#cbd5e1',
            '--on-accent': '#0f172a',
            '--accent-soft': 'rgba(203, 213, 225, 0.16)',
            '--btn-primary-bg': '#cbd5e1',
            '--btn-primary-border': '#cbd5e1',
            '--focus-ring-color': '#cbd5e1',
            '--canvas-chip': 'rgba(203, 213, 225, 0.18)',
          },
        },
      ],
    },
    {
      key: 'surface_tint',
      label: 'Surface tint',
      help: 'Harmonize chrome and cards with your accent hue or choose a warm or cool tone.',
      kind: 'choice',
      default: 'neutral',
      choices: [
        { value: 'neutral', label: 'Neutral' },
        {
          value: 'subtle',
          label: 'Subtle tint',
          light_tokens: {
            '--bg': 'color-mix(in oklab, var(--accent) 5%, #f5f5f2)',
            '--shell-bg': 'color-mix(in oklab, var(--accent) 5%, #f5f5f2)',
            '--sidebar': 'color-mix(in oklab, var(--accent) 4%, #f7f7f5)',
            '--sidebar-bg': 'color-mix(in oklab, var(--accent) 4%, #f7f7f5)',
            '--sidebar-bg-opaque':
              'color-mix(in oklab, var(--accent) 4%, #f7f7f5)',
            '--topbar-bg': 'color-mix(in oklab, var(--accent) 6%, #ffffff)',
            '--topbar-bg-opaque':
              'color-mix(in oklab, var(--accent) 6%, #ffffff)',
            '--surface': 'color-mix(in oklab, var(--accent) 4%, #fafaf8)',
            '--card-bg': 'color-mix(in oklab, var(--accent) 4%, #fafaf8)',
            '--card-bg-opaque':
              'color-mix(in oklab, var(--accent) 4%, #fafaf8)',
            '--border': 'color-mix(in oklab, var(--accent) 10%, #e5e5e1)',
            '--sidebar-border':
              'color-mix(in oklab, var(--accent) 10%, #e5e5e1)',
            '--topbar-border':
              'color-mix(in oklab, var(--accent) 10%, #e5e5e1)',
            '--card-border': 'color-mix(in oklab, var(--accent) 10%, #e5e5e1)',
            '--popover-border':
              'color-mix(in oklab, var(--accent) 10%, #e5e5e1)',
            '--dialog-border':
              'color-mix(in oklab, var(--accent) 10%, #e5e5e1)',
            '--canvas-paper': 'color-mix(in oklab, var(--accent) 2%, #ffffff)',
            '--flow-canvas-bg':
              'color-mix(in oklab, var(--accent) 4%, #f7f7f5)',
            '--scrollbar-thumb':
              'color-mix(in oklab, var(--accent) 24%, #76746f)',
            '--scrollbar-track': 'transparent',
          },
          dark_tokens: {
            '--bg': 'color-mix(in oklab, var(--accent) 6%, #171717)',
            '--shell-bg': 'color-mix(in oklab, var(--accent) 6%, #171717)',
            '--sidebar': 'color-mix(in oklab, var(--accent) 5%, #1d1d1d)',
            '--sidebar-bg': 'color-mix(in oklab, var(--accent) 5%, #1d1d1d)',
            '--sidebar-bg-opaque':
              'color-mix(in oklab, var(--accent) 5%, #1d1d1d)',
            '--topbar-bg': 'color-mix(in oklab, var(--accent) 8%, #252525)',
            '--topbar-bg-opaque':
              'color-mix(in oklab, var(--accent) 8%, #252525)',
            '--surface': 'color-mix(in oklab, var(--accent) 5%, #2b2b29)',
            '--card-bg': 'color-mix(in oklab, var(--accent) 5%, #2b2b29)',
            '--card-bg-opaque':
              'color-mix(in oklab, var(--accent) 5%, #2b2b29)',
            '--border': 'color-mix(in oklab, var(--accent) 11%, #363633)',
            '--sidebar-border':
              'color-mix(in oklab, var(--accent) 11%, #363633)',
            '--topbar-border':
              'color-mix(in oklab, var(--accent) 11%, #363633)',
            '--card-border': 'color-mix(in oklab, var(--accent) 11%, #363633)',
            '--popover-border':
              'color-mix(in oklab, var(--accent) 11%, #363633)',
            '--dialog-border':
              'color-mix(in oklab, var(--accent) 11%, #363633)',
            '--canvas-paper': 'color-mix(in oklab, var(--accent) 4%, #1e1e1e)',
            '--flow-canvas-bg':
              'color-mix(in oklab, var(--accent) 5%, #1d1d1d)',
            '--scrollbar-thumb':
              'color-mix(in oklab, var(--accent) 24%, #82827f)',
            '--scrollbar-track': 'transparent',
          },
        },
        {
          value: 'rich',
          label: 'Rich tint',
          light_tokens: {
            '--bg': 'color-mix(in oklab, var(--accent) 11%, #f5f5f2)',
            '--shell-bg': 'color-mix(in oklab, var(--accent) 11%, #f5f5f2)',
            '--sidebar': 'color-mix(in oklab, var(--accent) 9%, #f7f7f5)',
            '--sidebar-bg': 'color-mix(in oklab, var(--accent) 9%, #f7f7f5)',
            '--sidebar-bg-opaque':
              'color-mix(in oklab, var(--accent) 9%, #f7f7f5)',
            '--page': 'color-mix(in oklab, var(--accent) 2%, #ffffff)',
            '--main-bg': 'color-mix(in oklab, var(--accent) 2%, #ffffff)',
            '--main-bg-opaque':
              'color-mix(in oklab, var(--accent) 2%, #ffffff)',
            '--topbar-bg': 'color-mix(in oklab, var(--accent) 10%, #ffffff)',
            '--topbar-bg-opaque':
              'color-mix(in oklab, var(--accent) 10%, #ffffff)',
            '--surface': 'color-mix(in oklab, var(--accent) 8%, #fafaf8)',
            '--card-bg': 'color-mix(in oklab, var(--accent) 8%, #fafaf8)',
            '--card-bg-opaque':
              'color-mix(in oklab, var(--accent) 8%, #fafaf8)',
            '--popover-bg': 'color-mix(in oklab, var(--accent) 3%, #ffffff)',
            '--popover-bg-opaque':
              'color-mix(in oklab, var(--accent) 3%, #ffffff)',
            '--dialog-bg': 'color-mix(in oklab, var(--accent) 3%, #ffffff)',
            '--dialog-bg-opaque':
              'color-mix(in oklab, var(--accent) 3%, #ffffff)',
            '--border': 'color-mix(in oklab, var(--accent) 18%, #e5e5e1)',
            '--sidebar-border':
              'color-mix(in oklab, var(--accent) 18%, #e5e5e1)',
            '--topbar-border':
              'color-mix(in oklab, var(--accent) 18%, #e5e5e1)',
            '--card-border': 'color-mix(in oklab, var(--accent) 18%, #e5e5e1)',
            '--popover-border':
              'color-mix(in oklab, var(--accent) 18%, #e5e5e1)',
            '--dialog-border':
              'color-mix(in oklab, var(--accent) 18%, #e5e5e1)',
            '--canvas-paper': 'color-mix(in oklab, var(--accent) 4%, #ffffff)',
            '--flow-canvas-bg':
              'color-mix(in oklab, var(--accent) 8%, #f7f7f5)',
            '--scrollbar-thumb':
              'color-mix(in oklab, var(--accent) 32%, #6d6b66)',
            '--scrollbar-track': 'transparent',
          },
          dark_tokens: {
            '--bg': 'color-mix(in oklab, var(--accent) 13%, #171717)',
            '--shell-bg': 'color-mix(in oklab, var(--accent) 13%, #171717)',
            '--sidebar': 'color-mix(in oklab, var(--accent) 11%, #1d1d1d)',
            '--sidebar-bg': 'color-mix(in oklab, var(--accent) 11%, #1d1d1d)',
            '--sidebar-bg-opaque':
              'color-mix(in oklab, var(--accent) 11%, #1d1d1d)',
            '--page': 'color-mix(in oklab, var(--accent) 7%, #252525)',
            '--main-bg': 'color-mix(in oklab, var(--accent) 7%, #252525)',
            '--main-bg-opaque':
              'color-mix(in oklab, var(--accent) 7%, #252525)',
            '--topbar-bg': 'color-mix(in oklab, var(--accent) 10%, #252525)',
            '--topbar-bg-opaque':
              'color-mix(in oklab, var(--accent) 10%, #252525)',
            '--surface': 'color-mix(in oklab, var(--accent) 10%, #2b2b29)',
            '--card-bg': 'color-mix(in oklab, var(--accent) 10%, #2b2b29)',
            '--card-bg-opaque':
              'color-mix(in oklab, var(--accent) 10%, #2b2b29)',
            '--popover-bg': 'color-mix(in oklab, var(--accent) 8%, #252525)',
            '--popover-bg-opaque':
              'color-mix(in oklab, var(--accent) 8%, #252525)',
            '--dialog-bg': 'color-mix(in oklab, var(--accent) 8%, #252525)',
            '--dialog-bg-opaque':
              'color-mix(in oklab, var(--accent) 8%, #252525)',
            '--border': 'color-mix(in oklab, var(--accent) 19%, #363633)',
            '--sidebar-border':
              'color-mix(in oklab, var(--accent) 19%, #363633)',
            '--topbar-border':
              'color-mix(in oklab, var(--accent) 19%, #363633)',
            '--card-border': 'color-mix(in oklab, var(--accent) 19%, #363633)',
            '--popover-border':
              'color-mix(in oklab, var(--accent) 19%, #363633)',
            '--dialog-border':
              'color-mix(in oklab, var(--accent) 19%, #363633)',
            '--canvas-paper': 'color-mix(in oklab, var(--accent) 8%, #1e1e1e)',
            '--flow-canvas-bg':
              'color-mix(in oklab, var(--accent) 10%, #1d1d1d)',
            '--scrollbar-thumb':
              'color-mix(in oklab, var(--accent) 32%, #878683)',
            '--scrollbar-track': 'transparent',
          },
        },
        {
          value: 'warm',
          label: 'Warm',
          light_tokens: {
            '--bg': '#f4efe6',
            '--shell-bg': '#f4efe6',
            '--sidebar': '#f7f3eb',
            '--sidebar-bg': '#f7f3eb',
            '--sidebar-bg-opaque': '#f7f3eb',
            '--page': '#fffdf9',
            '--main-bg': '#fffdf9',
            '--main-bg-opaque': '#fffdf9',
            '--topbar-bg': '#fffdf9',
            '--topbar-bg-opaque': '#fffdf9',
            '--surface': '#f8f4ec',
            '--card-bg': '#f8f4ec',
            '--card-bg-opaque': '#f8f4ec',
            '--popover-bg': '#fffdf9',
            '--popover-bg-opaque': '#fffdf9',
            '--dialog-bg': '#fffdf9',
            '--dialog-bg-opaque': '#fffdf9',
            '--border': '#e6dfd2',
            '--sidebar-border': '#e6dfd2',
            '--topbar-border': '#e6dfd2',
            '--card-border': '#e6dfd2',
            '--popover-border': '#e6dfd2',
            '--dialog-border': '#e6dfd2',
            '--canvas-paper': '#fffdf9',
            '--flow-canvas-bg': '#f7f3eb',
            '--scrollbar-thumb': '#7f7263',
            '--scrollbar-track': 'transparent',
          },
          dark_tokens: {
            '--bg': '#1a1714',
            '--shell-bg': '#1a1714',
            '--sidebar': '#211d19',
            '--sidebar-bg': '#211d19',
            '--sidebar-bg-opaque': '#211d19',
            '--page': '#28241f',
            '--main-bg': '#28241f',
            '--main-bg-opaque': '#28241f',
            '--topbar-bg': '#28241f',
            '--topbar-bg-opaque': '#28241f',
            '--surface': '#2f2a24',
            '--card-bg': '#2f2a24',
            '--card-bg-opaque': '#2f2a24',
            '--popover-bg': '#28241f',
            '--popover-bg-opaque': '#28241f',
            '--dialog-bg': '#28241f',
            '--dialog-bg-opaque': '#28241f',
            '--border': '#3d362f',
            '--sidebar-border': '#3d362f',
            '--topbar-border': '#3d362f',
            '--card-border': '#3d362f',
            '--popover-border': '#3d362f',
            '--dialog-border': '#3d362f',
            '--canvas-paper': '#221e1a',
            '--flow-canvas-bg': '#211d19',
            '--scrollbar-thumb': '#8c8175',
            '--scrollbar-track': 'transparent',
          },
        },
        {
          value: 'cool',
          label: 'Cool',
          light_tokens: {
            '--bg': '#eff3f8',
            '--shell-bg': '#eff3f8',
            '--sidebar': '#f3f6fb',
            '--sidebar-bg': '#f3f6fb',
            '--sidebar-bg-opaque': '#f3f6fb',
            '--page': '#fcfdff',
            '--main-bg': '#fcfdff',
            '--main-bg-opaque': '#fcfdff',
            '--topbar-bg': '#fcfdff',
            '--topbar-bg-opaque': '#fcfdff',
            '--surface': '#f3f7fc',
            '--card-bg': '#f3f7fc',
            '--card-bg-opaque': '#f3f7fc',
            '--popover-bg': '#fcfdff',
            '--popover-bg-opaque': '#fcfdff',
            '--dialog-bg': '#fcfdff',
            '--dialog-bg-opaque': '#fcfdff',
            '--border': '#dbe2ec',
            '--sidebar-border': '#dbe2ec',
            '--topbar-border': '#dbe2ec',
            '--card-border': '#dbe2ec',
            '--popover-border': '#dbe2ec',
            '--dialog-border': '#dbe2ec',
            '--canvas-paper': '#fcfdff',
            '--flow-canvas-bg': '#f3f6fb',
            '--scrollbar-thumb': '#6d7a8c',
            '--scrollbar-track': 'transparent',
          },
          dark_tokens: {
            '--bg': '#13171f',
            '--shell-bg': '#13171f',
            '--sidebar': '#181d27',
            '--sidebar-bg': '#181d27',
            '--sidebar-bg-opaque': '#181d27',
            '--page': '#1f2531',
            '--main-bg': '#1f2531',
            '--main-bg-opaque': '#1f2531',
            '--topbar-bg': '#1f2531',
            '--topbar-bg-opaque': '#1f2531',
            '--surface': '#262d3b',
            '--card-bg': '#262d3b',
            '--card-bg-opaque': '#262d3b',
            '--popover-bg': '#1f2531',
            '--popover-bg-opaque': '#1f2531',
            '--dialog-bg': '#1f2531',
            '--dialog-bg-opaque': '#1f2531',
            '--border': '#323b4b',
            '--sidebar-border': '#323b4b',
            '--topbar-border': '#323b4b',
            '--card-border': '#323b4b',
            '--popover-border': '#323b4b',
            '--dialog-border': '#323b4b',
            '--canvas-paper': '#191f2a',
            '--flow-canvas-bg': '#181d27',
            '--scrollbar-thumb': '#7a879b',
            '--scrollbar-track': 'transparent',
          },
        },
      ],
    },
    {
      key: 'corners',
      label: 'Corner style',
      help: 'Control roundness on buttons, inputs, cards, and dialogs.',
      kind: 'choice',
      default: 'default',
      choices: [
        {
          value: 'sharp',
          label: 'Sharp',
          tokens: {
            '--radius-sm': '2px',
            '--radius-md': '4px',
            '--radius-lg': '6px',
            '--radius-control': '2px',
            '--radius-card': '6px',
            '--radius-dialog': '8px',
          },
        },
        { value: 'default', label: 'Balanced' },
        {
          value: 'rounded',
          label: 'Rounded',
          tokens: {
            '--radius-sm': '8px',
            '--radius-md': '12px',
            '--radius-lg': '16px',
            '--radius-control': '10px',
            '--radius-card': '16px',
            '--radius-dialog': '20px',
          },
        },
      ],
    },
    {
      key: 'layout',
      label: 'Window geometry',
      help: 'Choose classic edge-to-edge docked panes or floating rounded panes.',
      kind: 'choice',
      default: 'docked',
      choices: [
        { value: 'docked', label: 'Docked' },
        {
          value: 'floating',
          label: 'Floating panes',
          tokens: {
            '--shell-padding': '10px',
            '--shell-gap': '10px',
            '--shell-pane-radius': '16px',
            '--topbar-margin': '0px',
            '--topbar-radius': '0px',
            '--topbar-shadow': 'none',
            '--main-border': 'var(--border)',
          },
          light_tokens: {
            '--sidebar-shadow': '0 4px 16px rgba(15, 23, 42, 0.06)',
            '--main-shadow': '0 4px 18px rgba(15, 23, 42, 0.06)',
          },
          dark_tokens: {
            '--sidebar-shadow': '0 8px 24px rgba(0, 0, 0, 0.34)',
            '--main-shadow': '0 8px 26px rgba(0, 0, 0, 0.36)',
          },
        },
      ],
    },
  ],
}

const DEFAULT_THEME_PREVIEW: Readonly<{
  light: ThemePreviewSwatches
  dark: ThemePreviewSwatches
}> = {
  light: {
    shell: '#f5f5f2',
    sidebar: '#f7f7f5',
    page: '#ffffff',
    text: '#37352f',
    accent: '#1a6fc7',
    border: '#e5e5e1',
  },
  dark: {
    shell: '#171717',
    sidebar: '#1d1d1d',
    page: '#252525',
    text: '#e9e9e7',
    accent: '#6ea8ff',
    border: '#363633',
  },
}

export function hasCustomDefaultOptions(
  options?: ThemeOptionValues | null,
): boolean {
  if (!options) return false
  return (DEFAULT_THEME_MANIFEST.options ?? []).some(
    (opt) => options[opt.key] !== undefined && options[opt.key] !== opt.default,
  )
}

export function resolveDefaultPreview(
  options?: ThemeOptionValues | null,
): ThemePreview {
  if (!hasCustomDefaultOptions(options)) return DEFAULT_THEME_PREVIEW
  const build = (scheme: ThemeScheme): ThemePreviewSwatches => {
    const base =
      scheme === 'light'
        ? DEFAULT_THEME_PREVIEW.light
        : DEFAULT_THEME_PREVIEW.dark
    const { rootTokens } = resolveThemeTokens(
      DEFAULT_THEME_MANIFEST,
      scheme,
      options ?? {},
      true,
    )
    const accent = rootTokens['--accent'] ?? base.accent
    const substitute = (
      value: string | undefined,
      fallback: string,
    ): string => {
      if (!value) return fallback
      return value.replaceAll('var(--accent)', accent)
    }
    return {
      shell: substitute(
        rootTokens['--shell-bg'] ?? rootTokens['--bg'],
        base.shell,
      ),
      sidebar: substitute(
        rootTokens['--sidebar-bg-opaque'] ?? rootTokens['--sidebar'],
        base.sidebar,
      ),
      page: substitute(
        rootTokens['--main-bg-opaque'] ?? rootTokens['--page'],
        base.page,
      ),
      text: substitute(rootTokens['--text'], base.text),
      accent,
      border: substitute(rootTokens['--border'], base.border),
    }
  }
  return {
    light: build('light'),
    dark: build('dark'),
  }
}

export function createStarterCustomTheme(
  base?: ThemeManifest | null,
  defaultOptions?: ThemeOptionValues | null,
): ThemeManifest {
  if (base && base.id !== DEFAULT_THEME_ID) {
    const clone = JSON.parse(JSON.stringify(base)) as ThemeManifest
    return {
      ...clone,
      schema: 'planrs:theme@1',
      id: `custom.${clone.id.replace(/^custom\./, '').slice(0, 60)}`,
      name: clone.name.endsWith(' (Custom)')
        ? clone.name
        : `${clone.name.slice(0, 68)} (Custom)`,
      version: '1.0.0',
      public_key: '',
    }
  }

  const lightOverrides = hasCustomDefaultOptions(defaultOptions)
    ? resolveThemeTokens(
        DEFAULT_THEME_MANIFEST,
        'light',
        defaultOptions ?? {},
        true,
      )
    : null
  const darkOverrides = hasCustomDefaultOptions(defaultOptions)
    ? resolveThemeTokens(
        DEFAULT_THEME_MANIFEST,
        'dark',
        defaultOptions ?? {},
        true,
      )
    : null

  return {
    schema: 'planrs:theme@1',
    id: 'custom.my-theme',
    name: 'My Custom Theme',
    version: '1.0.0',
    summary: 'Personal customized theme',
    publisher: 'Personal',
    license: 'MIT',
    schemes: 'both',
    tags: ['custom'],
    variants: {
      light: {
        tokens: resolveStaticColorMixTokens(
          {
            ...DEFAULT_LIGHT_TOKENS,
            ...(lightOverrides?.rootTokens ?? {}),
            ...(lightOverrides?.canvasTokens ?? {}),
          },
          'light',
        ),
      },
      dark: {
        tokens: resolveStaticColorMixTokens(
          {
            ...DEFAULT_DARK_TOKENS,
            ...(darkOverrides?.rootTokens ?? {}),
            ...(darkOverrides?.canvasTokens ?? {}),
          },
          'dark',
        ),
      },
    },
    options: [],
  }
}
