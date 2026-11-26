import type { Preview } from '@storybook/svelte-vite'
import '../src/app.css'

const preview: Preview = {
  parameters: {
    layout: 'centered',
    controls: {
      expanded: true,
    },
  },
}

export default preview
