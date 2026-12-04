import { fileURLToPath } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig, type Plugin } from 'vite'

/**
 * Emits the list of hashed build assets so the service worker can precache
 * lazy chunks (for example the rich-text editor) before the user goes offline.
 */
function offlineAssetManifest(): Plugin {
  return {
    name: 'planrs-offline-assets',
    apply: 'build',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle)
        .filter((name) =>
          /\.(js|css|wasm|json|svg|png|jpe?g|gif|webp|woff2?)$/.test(name),
        )
        .map((name) => `/${name}`)
      this.emitFile({
        type: 'asset',
        fileName: 'sw-assets.json',
        source: JSON.stringify({
          version: Date.now().toString(36),
          assets,
        }),
      })
    },
  }
}

// These packages are only reached through lazy component imports. Listing them
// up front stops Vite from discovering them mid-session, which would force a
// full page reload ("new dependencies optimized") and drop editor state.
const PREBUNDLED_DEPENDENCIES = [
  '@tanstack/svelte-table',
  '@tiptap/core',
  '@tiptap/extension-bubble-menu',
  '@tiptap/extension-collaboration',
  '@tiptap/extension-color',
  '@tiptap/extension-document',
  '@tiptap/extension-link',
  '@tiptap/extension-paragraph',
  '@tiptap/extension-placeholder',
  '@tiptap/extension-text',
  '@tiptap/extension-text-style',
  '@tiptap/html',
  '@tiptap/pm/history',
  '@tiptap/pm/model',
  '@tiptap/pm/state',
  '@tiptap/pm/view',
  '@tiptap/starter-kit',
  '@tiptap/y-tiptap',
  'emoji-picker-element/picker',
  'y-protocols/awareness',
  'y-prosemirror',
  'yjs',
]

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte(), offlineAssetManifest()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  optimizeDeps: {
    include: PREBUNDLED_DEPENDENCIES,
  },
  server: {
    // The session cookie is HttpOnly and SameSite=Lax, so keeping the
    // browser on one origin and proxying to Axum avoids CORS entirely.
    host: 'localhost',
    port: 5173,
    // Pre-transform the entry graph during startup so the first hot update
    // does not have to compile the whole app on demand.
    warmup: {
      clientFiles: [
        './src/main.ts',
        './src/App.svelte',
        './src/lib/components/app/PageView.svelte',
        './src/lib/components/app/PageBody.svelte',
        './src/lib/components/app/PageTableCell.svelte',
        './src/lib/components/page/PageSections.svelte',
        './src/lib/components/editor/RichTextEditor.svelte',
        './src/lib/components/navigation/Sidebar.svelte',
        './src/lib/components/table/TableBlock.svelte',
        './src/lib/components/table/ViewTableBlock.svelte',
      ],
    },
    watch: {
      // Generated and static output must not wake the dev server. Watching
      // these directories causes slow, unrelated full reloads.
      ignored: [
        '**/storybook-static/**',
        '**/.svelte-check/**',
        '**/dist/**',
        '**/coverage/**',
      ],
    },
    proxy: {
      // The whole API lives under /api; the websocket upgrade endpoint is
      // included so the browser keeps a single origin in development too.
      '/api': {
        target: process.env.PLANRS_API_TARGET ?? 'http://127.0.0.1:3000',
        ws: true,
      },
    },
  },
})
