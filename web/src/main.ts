import '@/lib/api/legacyCacheBoot'
import { mount } from 'svelte'
import './app.css'
import { resetLegacyWorkspaceCaches } from '@/lib/api/offline'
import {
  prepareAppUpdateBeforeWasm,
  watchServiceWorkerRegistration,
} from '@/lib/app/core/appUpdate.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  pushState,
  syncExistingPushSubscription,
} from '@/lib/app/core/pushNotifications.svelte'
import App from './App.svelte'
if (
  import.meta.env.DEV &&
  typeof __PLANRS_AGENT_OTEL__ === 'boolean' &&
  __PLANRS_AGENT_OTEL__
) {
  void import('@/lib/api/devTelemetry')
    .then(({ installDevTelemetry }) => installDevTelemetry())
    .catch(() => {})
}
void prepareAppUpdateBeforeWasm()
  .then((updating) => {
    if (updating) return
    return import('@/lib/api/wasm').then(({ initWasm }) => initWasm())
  })
  .catch(() => {})

await resetLegacyWorkspaceCaches()

const target = document.getElementById('app')
if (!target) throw new Error('Missing #app mount point')

const app = mount(App, {
  target,
})
if (import.meta.env.DEV) {
  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistrations()
      .then((registrations) =>
        Promise.all(
          registrations.map((registration) => registration.unregister()),
        ),
      )
      .catch(() => {})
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
        .catch(() => {})
    }
  }
} else if ('serviceWorker' in navigator) {
  const registerServiceWorker = () => {
    void navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((registration) => {
        watchServiceWorkerRegistration(registration)
        return navigator.serviceWorker.ready
      })
      .then(() => {
        if (authState.session && !pushState.subscribed) {
          void syncExistingPushSubscription()
        }
      })
      .catch(() => {})
  }
  if (document.readyState === 'complete') {
    registerServiceWorker()
  } else {
    window.addEventListener('load', registerServiceWorker, { once: true })
  }
}
if (import.meta.hot) {
  import.meta.hot.accept('./lib/api/offline', () => {})
}

export default app
