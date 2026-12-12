/**
 * Built-in Default Light/Dark token references and Theme Studio fork helpers
 * (DR-0105, FR-THEME-001, FR-THEME-031).
 */
import type { ThemeManifest, ThemePreview } from './schema'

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

export const DEFAULT_THEME_PREVIEW: ThemePreview = {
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

/**
 * Creates a clean, editable personal custom theme forked from either Default
 * or an installed workspace theme (`FR-THEME-031`).
 */
export function createStarterCustomTheme(
  base?: ThemeManifest | null,
): ThemeManifest {
  if (base) {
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
      light: { tokens: { ...DEFAULT_LIGHT_TOKENS } },
      dark: { tokens: { ...DEFAULT_DARK_TOKENS } },
    },
    options: [],
  }
}
