import { mount } from 'svelte'
import './app.css'
import { resetLegacyWorkspaceCaches } from '@/lib/api/offline'
import { watchServiceWorkerRegistration } from '@/lib/app/core/appUpdate.svelte'

// Ephemeral dev preview telemetry bridge (DR-0088); dead-code eliminated in
// production builds (`__PLANRS_AGENT_OTEL__` is false for `vite build`).
if (
  import.meta.env.DEV &&
  typeof __PLANRS_AGENT_OTEL__ === 'boolean' &&
  __PLANRS_AGENT_OTEL__
) {
  void import('@/lib/api/devTelemetry')
    .then(({ installDevTelemetry }) => installDevTelemetry())
    .catch(() => {
      // Dev telemetry must never block booting the app.
    })
}

// Start fetching and compiling WASM immediately; it does not read workspace
// caches, so it overlaps with cache migration and loading the App chunk.
void import('@/lib/api/wasm')
  .then(({ initWasm }) => initWasm())
  .catch(() => {
    // `boot.ts` awaits `initWasm()` and reports any failure in `bootError`.
  })

await resetLegacyWorkspaceCaches()

// The app's stores read the workspace caches as their modules load, so the
// app is imported only after the legacy reset has run.
const { default: App } = await import('./App.svelte')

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
  const registerServiceWorker = () => {
    void navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        watchServiceWorkerRegistration(registration)
      })
      .catch(() => {
        // Offline support is an enhancement; the app still works online.
      })
  }
  if (document.readyState === 'complete') {
    registerServiceWorker()
  } else {
    window.addEventListener('load', registerServiceWorker, { once: true })
  }
}

// This entry module is not a component, so Vite would fall back to a full page
// reload whenever `src/lib/api/offline.ts` changes. Accepting that dependency keeps
// the update inside the app's HMR boundaries instead; the UI itself is
// refreshed through the component that imports it.
if (import.meta.hot) {
  import.meta.hot.accept('./lib/api/offline', () => {
    // The boot-time legacy cache reset only matters on a page load.
  })
}

export default app
