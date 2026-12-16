<script lang="ts">
  import "@/styles/appearance.css";
  import {
    type ThemePreview,
    type ThemePreviewSwatches,
    type ThemeScheme,
    validateThemeColor,
    validateThemeTokenValue,
  } from '@/lib/models/theme/schema'

  interface Props {
    name: string
    preview?: ThemePreview | null
    icon?: string | null
    scheme?: ThemeScheme
    floating?: boolean
    compact?: boolean
  }

  let {
    preview = null,
    icon = null,
    scheme = 'light',
    floating = false,
    compact = false,
  }: Props = $props()

  const FALLBACK_LIGHT: ThemePreviewSwatches = {
    shell: '#f5f5f2',
    sidebar: '#f7f7f5',
    page: '#ffffff',
    text: '#37352f',
    accent: '#1a6fc7',
    border: '#e5e5e1',
  }

  const FALLBACK_DARK: ThemePreviewSwatches = {
    shell: '#171717',
    sidebar: '#1d1d1d',
    page: '#252525',
    text: '#e9e9e7',
    accent: '#6ea8ff',
    border: '#363633',
  }

  function safePaint(raw: string | undefined, fallback: string): string {
    if (raw && validateThemeTokenValue('--shell-bg', raw) === null) return raw
    return fallback
  }

  function safeColor(raw: string | undefined, fallback: string): string {
    if (raw && validateThemeColor(raw) === null) return raw
    return fallback
  }

  const swatches = $derived.by<ThemePreviewSwatches>(() => {
    const fallback = scheme === 'dark' ? FALLBACK_DARK : FALLBACK_LIGHT
    const chosen =
      (scheme === 'dark' ? preview?.dark : preview?.light) ??
      (scheme === 'dark' ? preview?.light : preview?.dark) ??
      fallback
    return {
      shell: safePaint(chosen.shell, fallback.shell),
      sidebar: safePaint(chosen.sidebar, fallback.sidebar),
      page: safePaint(chosen.page, fallback.page),
      text: safeColor(chosen.text, fallback.text),
      accent: safeColor(chosen.accent, fallback.accent),
      border: safeColor(chosen.border, fallback.border),
    }
  })
</script>

<div
  class="theme-preview-frame"
  class:floating
  class:compact
  style:--pv-shell={swatches.shell}
  style:--pv-sidebar={swatches.sidebar}
  style:--pv-page={swatches.page}
  style:--pv-text={swatches.text}
  style:--pv-accent={swatches.accent}
  style:--pv-border={swatches.border}
  aria-hidden="true"
>
  <div class="theme-preview-shell">
    <div class="theme-preview-sidebar">
      <div class="theme-preview-brand">
        {#if icon}
          <img class="theme-preview-icon-img" src={icon} alt="" />
        {:else}
          <span class="theme-preview-icon-dot"></span>
        {/if}
        <span class="theme-preview-bar short"></span>
      </div>
      <div class="theme-preview-nav-item active"></div>
      <div class="theme-preview-nav-item"></div>
      <div class="theme-preview-nav-item short"></div>
    </div>
    <div class="theme-preview-main">
      <div class="theme-preview-topbar">
        <span class="theme-preview-bar tiny"></span>
        <span class="theme-preview-pill"></span>
      </div>
      <div class="theme-preview-sheet">
        <div class="theme-preview-title"></div>
        <div class="theme-preview-line"></div>
        <div class="theme-preview-line med"></div>
        <div class="theme-preview-cta"></div>
      </div>
    </div>
  </div>
</div>
