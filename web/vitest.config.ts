import { readdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vitest/config'

const WEB_ROOT = fileURLToPath(new URL('.', import.meta.url))
const SRC_ROOT = fileURLToPath(new URL('./src', import.meta.url))

const ISOLATION_PATTERN =
  /\b(?:vi\.(?:mock|doMock|resetModules)|stopDeviceWrites|clearDeviceData)\(/
const WASM_FALLBACK_PATTERN =
  /\b(?:isWasmLoaded|entryLabelPayload|entryLabelHtml|clipboardEntryNewBlocks|pageSectionsFromClipboard)\b/
const WASM_INIT_PATTERN = /\binitWasm\(/
const DOM_PATTERN =
  /@testing-library\/|@tiptap\/|[/'"`][A-Z][^/'"`]*\.svelte['"`]|\b(?:document\.(?:create\w*|query\w*|getElement\w*|body|head|activeElement|addEventListener|removeEventListener|dispatchEvent|documentElement|styleSheets|execCommand|elementFromPoint|hasFocus)|(?:Object\.defineProperty|Reflect\.deleteProperty|vi\.spyOn)\(\s*(?:document|window|navigator)\b|window\.|DOMParser|matchMedia|ResizeObserver|IntersectionObserver|MutationObserver|getComputedStyle|HTMLElement|HTML[A-Z]\w+Element|SVGElement|ShadowRoot|CustomEvent|KeyboardEvent|MouseEvent|PointerEvent|FocusEvent|ClipboardEvent|DragEvent|InputEvent|StorageEvent|requestAnimationFrame|cancelAnimationFrame|navigator\.|history\.(?:pushState|replaceState|back|forward|go|state|length)\b|location\.(?:hash|href|pathname|search|origin)|cacheRoute|readCachedRoute|clipboardEntryBlocks|pageSectionsFromClipboard|richTextToPlainText|inertHtml|clipboardHtml|tableCellValueFromHtml|tableCellChecklistSource|DataTransfer)\b/

function collectUnitTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectUnitTestFiles(full, out)
      continue
    }
    if (
      entry.isFile() &&
      entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.browser.test.ts')
    ) {
      out.push(relative(WEB_ROOT, full).replaceAll('\\', '/'))
    }
  }
  return out
}

const BROWSER_APP_TEST_PATTERN =
  /^src\/lib\/app\/(?:boot|automations\/(?:automationHandles\.svelte|automationRunner|automationValues\.svelte)|canvas\/(?:canvas\.svelte|canvasSections\.svelte)|core\/syncProgress\.svelte|page\/(?:blockComments\.svelte|checklistEntries|checklistPaste|pageDocument\.svelte|pageDocument\.updateOrder|pageProperties\.svelte|referenceLabels\.svelte|tableRows\.svelte|viewPreviews))\.test\.ts$/

function partitionUnitTestFiles(): {
  isolatedDomFiles: string[]
  isolatedNodeFiles: string[]
  sharedFiles: string[]
  nodeFiles: string[]
} {
  const isolatedDomFiles: string[] = []
  const isolatedNodeFiles: string[] = []
  const sharedFiles: string[] = []
  const nodeFiles: string[] = []
  for (const rel of collectUnitTestFiles(SRC_ROOT).sort()) {
    const source = readFileSync(join(WEB_ROOT, rel), 'utf8')
    const needsWasmUnloaded =
      WASM_FALLBACK_PATTERN.test(source) && !WASM_INIT_PATTERN.test(source)
    const needsDom =
      rel.startsWith('src/lib/components/') ||
      BROWSER_APP_TEST_PATTERN.test(rel) ||
      DOM_PATTERN.test(source)
    if (ISOLATION_PATTERN.test(source) || needsWasmUnloaded) {
      if (needsDom) isolatedDomFiles.push(rel)
      else isolatedNodeFiles.push(rel)
    } else if (!needsDom) {
      nodeFiles.push(rel)
    } else {
      sharedFiles.push(rel)
    }
  }
  return { isolatedDomFiles, isolatedNodeFiles, sharedFiles, nodeFiles }
}

const { isolatedDomFiles, isolatedNodeFiles, sharedFiles, nodeFiles } =
  partitionUnitTestFiles()
const maxWorkers = Math.max(
  1,
  Math.min(12, Math.floor(availableParallelism() / 2)),
)

export default defineConfig({
  plugins: [svelte()],
  resolve: {
    alias: {
      '@': SRC_ROOT,
    },
    conditions: ['browser'],
  },
  test: {
    pool: 'forks',
    maxWorkers,
    globalSetup: ['./src/test/global-setup.ts'],
    projects: [
      {
        extends: true,
        test: {
          name: 'shared',
          environment: 'jsdom',
          isolate: false,
          include: sharedFiles,
          setupFiles: ['./src/test/setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'isolated',
          environment: 'jsdom',
          isolate: true,
          include: isolatedDomFiles,
          setupFiles: ['./src/test/setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'isolated-node',
          environment: 'node',
          isolate: true,
          include: isolatedNodeFiles,
          setupFiles: ['./src/test/setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          isolate: false,
          include: nodeFiles,
          setupFiles: ['./src/test/setup.ts'],
        },
      },
    ],
  },
})
