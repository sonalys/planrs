import { mount } from 'svelte'
import './app.css'
import App from './App.svelte'
import { resetLegacyWorkspaceCaches } from './lib/api/offline'

await resetLegacyWorkspaceCaches()

const target = document.getElementById('app')
if (!target) throw new Error('Missing #app mount point')

const app = mount(App, {
  target,
})

// A service worker is a production optimization. In development its
// cache-first asset handler serves stale modules and fights Vite's HMR, so
// remove any registration left over from a previous production visit.
if (import.meta.env.DEV) {
  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistrations()
      .then((registrations) =>
        Promise.all(
          registrations.map((registration) => registration.unregister()),
        ),
      )
      .catch(() => {
        // A blocked registration must not stop the dev server.
      })
    if ('caches' in window) {
      void caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((key) => key.startsWith('planrs-shell-'))
              .map((key) => caches.delete(key)),
          ),
        )
        .catch(() => {
          // Cache cleanup is best effort.
        })
    }
  }
} else if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // Offline support is an enhancement; the app still works online.
    })
  })
}

// This entry module is not a component, so Vite would fall back to a full page
// reload whenever `src/lib/api/offline.ts` changes. Accepting that dependency
// keeps the update inside the app's HMR boundaries instead; the UI itself is
// refreshed through the component that imports it.
if (import.meta.hot) {
  import.meta.hot.accept('./lib/api/offline', () => {
    // The boot-time legacy cache reset only matters on a page load.
  })
}

export default app
