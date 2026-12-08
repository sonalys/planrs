import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { afterEach } from 'vitest'
import '@/app.css'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'

// DR-0068 (c): every editor transaction a test makes is checked against the
// rich-text format; one that does not hold to it fails the test.
refuseFormatMisfitsForTests(true)

afterEach(() => {
  cleanup()
})
