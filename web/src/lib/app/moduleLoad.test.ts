import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type ExportDeclaration,
  type ImportClause,
  isExportDeclaration,
  isImportDeclaration,
  isNamespaceExport,
  isNamespaceImport,
  isStringLiteral,
  SyntaxKind,
} from 'typescript/ast'
import { API } from 'typescript/sync'
import { describe, expect, it, vi } from 'vitest'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const APP_ROOT = fileURLToPath(new URL('.', import.meta.url))
const SRC_ROOT = resolve(APP_ROOT, '../..')

function toGlobKey(absPath: string): string {
  return `./${relative(APP_ROOT, absPath).replaceAll('\\', '/')}`
}

function resolveAppTarget(
  fromAbs: string,
  specifier: string,
  knownKeys: ReadonlySet<string>,
): string | null {
  let base: string
  if (specifier.startsWith('@/')) {
    base = join(SRC_ROOT, specifier.slice(2))
  } else if (specifier.startsWith('.')) {
    base = resolve(dirname(fromAbs), specifier)
  } else {
    return null
  }
  for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
    const key = toGlobKey(candidate)
    if (knownKeys.has(key)) return key
  }
  return null
}

function hasRuntimeImportBinding(clause: ImportClause | undefined): boolean {
  if (!clause) return true
  if (clause.phaseModifier === SyntaxKind.TypeKeyword) return false
  if (clause.name) return true
  const bindings = clause.namedBindings
  if (!bindings) return false
  if (isNamespaceImport(bindings)) return true
  return bindings.elements.some((element) => !element.isTypeOnly)
}

function hasRuntimeExportBinding(node: ExportDeclaration): boolean {
  if (node.isTypeOnly) return false
  const clause = node.exportClause
  if (!clause || isNamespaceExport(clause)) return true
  return clause.elements.some((element) => !element.isTypeOnly)
}

function runtimeImportsOf(
  api: API,
  key: string,
  knownKeys: ReadonlySet<string>,
): string[] {
  const absPath = resolve(APP_ROOT, key)
  const source = readFileSync(absPath, 'utf8')
  const retained = api.createSourceFile(absPath, source)
  try {
    const sf = retained.sourceFile
    const edges = new Set<string>()
    for (const stmt of sf.statements) {
      let specifier: string | null = null
      if (
        isImportDeclaration(stmt) &&
        isStringLiteral(stmt.moduleSpecifier) &&
        hasRuntimeImportBinding(stmt.importClause)
      ) {
        specifier = stmt.moduleSpecifier.text
      } else if (
        isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        isStringLiteral(stmt.moduleSpecifier) &&
        hasRuntimeExportBinding(stmt)
      ) {
        specifier = stmt.moduleSpecifier.text
      }
      if (!specifier) continue
      const target = resolveAppTarget(absPath, specifier, knownKeys)
      if (target) edges.add(target)
    }
    return [...edges].sort()
  } finally {
    retained.dispose()
  }
}

function computeSccs(
  keys: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0
  const stack: string[] = []
  const onStack = new Set<string>()
  const index = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const components: string[][] = []

  const visit = (node: string): void => {
    index.set(node, nextIndex)
    lowlink.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)
    for (const neighbor of adj.get(node) ?? []) {
      if (!index.has(neighbor)) {
        visit(neighbor)
        lowlink.set(
          node,
          Math.min(lowlink.get(node) ?? 0, lowlink.get(neighbor) ?? 0),
        )
      } else if (onStack.has(neighbor)) {
        lowlink.set(
          node,
          Math.min(lowlink.get(node) ?? 0, index.get(neighbor) ?? 0),
        )
      }
    }
    if (lowlink.get(node) === index.get(node)) {
      const comp: string[] = []
      while (stack.length > 0) {
        const member = stack.pop()
        if (!member) break
        onStack.delete(member)
        comp.push(member)
        if (member === node) break
      }
      components.push(comp.sort())
    }
  }

  for (const key of keys) {
    if (!index.has(key)) visit(key)
  }
  return components
}

function isCyclicComponent(
  comp: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (comp.length > 1) return true
  const single = comp[0]
  return Boolean(single && (adj.get(single) ?? []).includes(single))
}

const allKeys = Object.keys(modules).sort()
const knownKeys = new Set(allKeys)
const graph = (() => {
  const api = new API()
  try {
    return new Map(
      allKeys.map((key) => [key, runtimeImportsOf(api, key, knownKeys)]),
    )
  } finally {
    api.close()
  }
})()
const sccs = computeSccs(allKeys, graph)
const acyclicKeys = sccs
  .filter((comp) => !isCyclicComponent(comp, graph))
  .flat()
  .sort()
const cyclicKeys = sccs
  .filter((comp) => isCyclicComponent(comp, graph))
  .flat()
  .sort()

describe('app modules', () => {
  it('finds the modules and partitions runtime SCCs via TypeScript AST', () => {
    expect(allKeys.length).toBeGreaterThan(40)
    expect(acyclicKeys.length + cyclicKeys.length).toBe(allKeys.length)
    expect(graph.get('./automations/automations.svelte.ts')).toContain(
      './automations/automationRunner.ts',
    )
  })

  it('loads every acyclic module without error', async () => {
    vi.resetModules()
    for (const path of acyclicKeys) {
      await expect(modules[path]?.()).resolves.toBeDefined()
    }
  }, 30_000)

  it.each(cyclicKeys)(
    '%s loads cleanly as a cyclic SCC entry point',
    async (path) => {
      vi.resetModules()
      await expect(modules[path]?.()).resolves.toBeDefined()
    },
    30_000,
  )
})
