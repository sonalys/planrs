import { mount } from 'svelte'
import './app.css'
import App from './App.svelte'
import { resetLegacyWorkspaceCaches } from './lib/offline'

await resetLegacyWorkspaceCaches()

const target = document.getElementById('app')
if (!target) throw new Error('Missing #app mount point')

const app = mount(App, {
  target,
})

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // Offline support is an enhancement; the app still works online.
    })
  })
}

// This entry module is not a component, so Vite would fall back to a full page
// reload whenever `src/lib/offline.ts` changes. Accepting that dependency keeps
// the update inside the app's HMR boundaries instead; the UI itself is
// refreshed through the component that imports it.
if (import.meta.hot) {
  import.meta.hot.accept('./lib/offline', () => {
    // The boot-time legacy cache reset only matters on a page load.
  })
}

export default app
