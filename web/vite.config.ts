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
        .filter((name) => /\.(js|css|wasm|json|svg|png|jpe?g|gif|webp|woff2?)$/.test(name))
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

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte(), offlineAssetManifest()],
  server: {
    // The session cookie is HttpOnly and SameSite=Lax, so keeping the
    // browser on one origin and proxying to Axum avoids CORS entirely.
    host: 'localhost',
    port: 5173,
    proxy: {
      '/login': 'http://127.0.0.1:3000',
      '/whoami': 'http://127.0.0.1:3000',
      '/accounts': 'http://127.0.0.1:3000',
      '/users': 'http://127.0.0.1:3000',
      '/access': 'http://127.0.0.1:3000',
      '/documents': 'http://127.0.0.1:3000',
      '/ws': {
        target: 'ws://127.0.0.1:3000',
        ws: true,
      },
    },
  },
})
