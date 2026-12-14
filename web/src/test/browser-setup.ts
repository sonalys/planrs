import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { afterEach } from 'vitest'
import '@/app.css'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'
refuseFormatMisfitsForTests(true)

afterEach(() => {
  cleanup()
})
