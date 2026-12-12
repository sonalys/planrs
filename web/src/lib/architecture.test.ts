import { readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/*
 * Automated frontend architectural boundary gate (DR-0028, DR-0083).
 *
 * Statically scans production source files under `web/src/` and enforces:
 * 1. Strict DR-0028 Option A component boundary (`components/*` outside
 *    `components/app/**` never imports `@/lib/app/` or `@/lib/components/app/`).
 * 2. Pure library layers (`utils`, `storage`, `models`, `api`, `collab`,
 *    `drag`, `editor`, `navigation`, `table`) never import `@/lib/app/` or
 *    `@/lib/components/` (single documented allowlist for `virtualSections.ts`).
 * 3. Leaf layers (`utils`, `storage`) never import `@/lib/models/`, `@/lib/api/`,
 *    or higher layers.
 * 4. Domain models (`lib/models/**`) never import `@/lib/api/` or `@/wasm/`.
 * 5. App core (`lib/app/core/**`) never imports downward into feature domains
 *    (`workspace/`, `page/`, `canvas/`, `automations/`, `plugins/`).
 * 6. App state modules (`lib/app/**`) register zero `$effect(` / `$effect.root(`
 *    calls directly (effects belong exclusively in `App.svelte` and components).
 * 7. Import convention (`AGENTS.md`): zero cross-directory relative imports
 *    (`../`, `./sub/`) and zero same-directory `@/` alias imports.
 * 8. App state modules (`lib/app/**`) never import `@/lib/components/**`.
 */

const SRC_ROOT = resolve(import.meta.dirname, '..')
const EXCLUDED_TOP_DIRS = new Set(['wasm', 'test', 'stories'])
const PURE_LIB_LAYERS = [
  'lib/utils/',
  'lib/storage/',
  'lib/models/',
  'lib/api/',
  'lib/collab/',
  'lib/drag/',
  'lib/editor/',
  'lib/navigation/',
  'lib/table/',
] as const

const PURE_TO_COMPONENT_ALLOWLIST = new Map<string, ReadonlySet<string>>([
  [
    'lib/editor/virtualSections.ts',
    new Set([
      '@/lib/components/page/PageSectionHost.svelte',
      '@/lib/components/page/pageSectionHostContext',
    ]),
  ],
])

const CORE_FORBIDDEN_DOMAIN_PATTERN =
  /^@\/lib\/app\/(?:workspace|page|canvas|map|automations|plugins|themes)\//
const EFFECT_CALL_PATTERN = /\$effect(?:\s*\.\s*(?:root|pre))?\s*\(/

interface SourceFile {
  /** Posix path relative to `web/src/` (e.g. `lib/app/core/auth.svelte.ts`). */
  rel: string
  /** Directory relative to `web/src/` (empty string for root files). */
  dir: string
  /** Comment-stripped script source(s). */
  scriptCode: string
  /** Extracted module specifiers (static, re-export, side-effect, dynamic). */
  imports: string[]
}

function walkProdFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      const top = relative(SRC_ROOT, full).replaceAll('\\', '/').split('/')[0]
      if (top && EXCLUDED_TOP_DIRS.has(top)) continue
      walkProdFiles(full, out)
      continue
    }
    if (!entry.isFile()) continue
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.svelte')) continue
    if (
      entry.name.endsWith('.test.ts') ||
      entry.name.endsWith('.browser.test.ts') ||
      entry.name.endsWith('.stories.ts') ||
      entry.name.endsWith('.d.ts')
    ) {
      continue
    }
    out.push(full)
  }
  return out
}

/**
 * Strip `//` and `/* ... *\/` comments from JS/TS source while leaving string
 * literals intact so comments cannot cause false positives.
 */
function stripJsComments(source: string): string {
  let out = ''
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < len) {
        const cur = source[i]
        out += cur
        if (cur === '\\') {
          i += 1
          if (i < len) out += source[i]
        } else if (cur === quote) {
          i += 1
          break
        }
        i += 1
      }
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < len && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function extractScriptImports(cleanJs: string): string[] {
  const specs: string[] = []
  // Static `import ... from '...'` and `export ... from '...'`
  for (const match of cleanJs.matchAll(/(?:^|\s)from\s+['"]([^'"]+)['"]/g)) {
    if (match[1]) specs.push(match[1])
  }
  // Side-effect `import '...'`
  for (const match of cleanJs.matchAll(
    /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g,
  )) {
    if (match[1]) specs.push(match[1])
  }
  // Dynamic `import('...')` (excluding `import.meta...`)
  for (const match of cleanJs.matchAll(
    /(?<!\.)\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  )) {
    if (match[1]) specs.push(match[1])
  }
  return specs
}

function parseSourceFile(fullPath: string): SourceFile {
  const rel = relative(SRC_ROOT, fullPath).replaceAll('\\', '/')
  const rawDir = dirname(rel).replaceAll('\\', '/')
  const dir = rawDir === '.' ? '' : rawDir
  const raw = readFileSync(fullPath, 'utf8')

  if (!rel.endsWith('.svelte')) {
    const scriptCode = stripJsComments(raw)
    return {
      rel,
      dir,
      scriptCode,
      imports: extractScriptImports(scriptCode),
    }
  }

  const scriptBlocks: string[] = []
  const withoutScripts = raw.replace(
    /<script\b[^>]*>([\s\S]*?)<\/script>/g,
    (_full, body: string) => {
      scriptBlocks.push(stripJsComments(body))
      return ''
    },
  )
  const templateWithoutStyleAndComments = withoutScripts
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')

  const scriptCode = scriptBlocks.join('\n')
  const imports = extractScriptImports(scriptCode)
  // Svelte templates may contain `{#await import('...')}` dynamic imports.
  for (const match of templateWithoutStyleAndComments.matchAll(
    /(?<!\.)\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  )) {
    if (match[1]) imports.push(match[1])
  }

  return { rel, dir, scriptCode, imports }
}

const prodFiles: SourceFile[] = walkProdFiles(SRC_ROOT)
  .sort()
  .map(parseSourceFile)

describe('frontend architecture boundaries (DR-0028, DR-0083)', () => {
  it('scans the production web/src tree', () => {
    expect(prodFiles.length).toBeGreaterThan(300)
  })

  it('1. non-app components never import @/lib/app/ or @/lib/components/app/', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (
        !file.rel.startsWith('lib/components/') ||
        file.rel.startsWith('lib/components/app/')
      ) {
        continue
      }
      for (const spec of file.imports) {
        if (
          spec.startsWith('@/lib/app/') ||
          spec.startsWith('@/lib/components/app/')
        ) {
          violations.push(`${file.rel} -> ${spec}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('2. pure lib layers never import @/lib/app/ or @/lib/components/ (except documented virtualSections host)', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (!PURE_LIB_LAYERS.some((prefix) => file.rel.startsWith(prefix))) {
        continue
      }
      const allowed = PURE_TO_COMPONENT_ALLOWLIST.get(file.rel)
      for (const spec of file.imports) {
        if (
          !spec.startsWith('@/lib/app/') &&
          !spec.startsWith('@/lib/components/')
        ) {
          continue
        }
        if (allowed?.has(spec)) continue
        violations.push(`${file.rel} -> ${spec}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('3. leaf layers (lib/utils, lib/storage) never import models, api, or higher layers', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (
        !file.rel.startsWith('lib/utils/') &&
        !file.rel.startsWith('lib/storage/')
      ) {
        continue
      }
      for (const spec of file.imports) {
        if (
          spec.startsWith('@/') &&
          !spec.startsWith('@/lib/utils/') &&
          !spec.startsWith('@/lib/storage/')
        ) {
          violations.push(`${file.rel} -> ${spec}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('4. lib/models never imports @/lib/api/ or @/wasm/', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (!file.rel.startsWith('lib/models/')) continue
      for (const spec of file.imports) {
        if (spec.startsWith('@/lib/api/') || spec.startsWith('@/wasm/')) {
          violations.push(`${file.rel} -> ${spec}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('5. lib/app/core never imports downward into feature domains', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (!file.rel.startsWith('lib/app/core/')) continue
      for (const spec of file.imports) {
        if (CORE_FORBIDDEN_DOMAIN_PATTERN.test(spec)) {
          violations.push(`${file.rel} -> ${spec}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('6. lib/app modules never register $effect() or $effect.root() directly', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (!file.rel.startsWith('lib/app/')) continue
      if (EFFECT_CALL_PATTERN.test(file.scriptCode)) {
        violations.push(file.rel)
      }
    }
    expect(violations).toEqual([])
  })

  it('7. production files follow AGENTS.md import conventions (no cross-dir relative or same-dir @/ imports)', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      for (const spec of file.imports) {
        if (spec.startsWith('../') || /^\.\/[^/]+\//.test(spec)) {
          violations.push(`${file.rel} -> cross-dir relative "${spec}"`)
        } else if (spec.startsWith('@/')) {
          const targetDirRaw = dirname(spec.slice(2)).replaceAll('\\', '/')
          const targetDir = targetDirRaw === '.' ? '' : targetDirRaw
          if (targetDir === file.dir) {
            violations.push(`${file.rel} -> same-dir alias "${spec}"`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('8. lib/app modules never import @/lib/components/', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      if (!file.rel.startsWith('lib/app/')) continue
      for (const spec of file.imports) {
        if (spec.startsWith('@/lib/components/')) {
          violations.push(`${file.rel} -> ${spec}`)
        }
      }
    }
    expect(violations).toEqual([])
  })
})
