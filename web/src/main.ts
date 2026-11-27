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

export default app
