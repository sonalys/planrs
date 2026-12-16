import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const APP_ROOT = fileURLToPath(new URL('.', import.meta.url))
const SRC_ROOT = resolve(APP_ROOT, '../..')

const STATIC_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\s)([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g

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

function runtimeImportsOf(
  key: string,
  knownKeys: ReadonlySet<string>,
): string[] {
  const absPath = resolve(APP_ROOT, key)
  const source = readFileSync(absPath, 'utf8')
  const edges = new Set<string>()
  STATIC_IMPORT_RE.lastIndex = 0
  let match = STATIC_IMPORT_RE.exec(source)
  while (match !== null) {
    const clause = match[1] ?? ''
    const specifier = match[2] ?? match[3] ?? ''
    let typeOnly = false
    if (clause) {
      const brace = clause.match(/\{([\s\S]*)\}/)
      if (
        brace &&
        !clause.trim().startsWith('*') &&
        !/^[^,{]+\s*,/.test(clause.trim())
      ) {
        const parts = brace[1]
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
        if (parts.length > 0 && parts.every((part) => part.startsWith('type '))) {
          typeOnly = true
        }
      }
    }
    if (!typeOnly) {
      const target = resolveAppTarget(absPath, specifier, knownKeys)
      if (target) edges.add(target)
    }
    match = STATIC_IMPORT_RE.exec(source)
  }
  return [...edges].sort()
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

function selectSccEntrypoints(
  component: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): string[] {
  const memberSet = new Set(component)
  const inDegree = new Map<string, number>()
  const outDegree = new Map<string, number>()
  for (const node of component) {
    const intra = (adj.get(node) ?? []).filter((dep) => memberSet.has(dep))
    outDegree.set(node, intra.length)
    for (const dep of intra) {
      inDegree.set(dep, (inDegree.get(dep) ?? 0) + 1)
    }
  }

  const chosen = new Set<string>()
  const byHubRank = [...component].sort(
    (a, b) =>
      (inDegree.get(b) ?? 0) - (inDegree.get(a) ?? 0) || a.localeCompare(b),
  )
  for (const node of byHubRank.slice(0, Math.min(2, byHubRank.length))) {
    chosen.add(node)
  }
  const bySubsystem = new Map<string, string[]>()
  for (const node of component) {
    const subsystem = node.split('/')[1] ?? ''
    const group = bySubsystem.get(subsystem) ?? []
    group.push(node)
    bySubsystem.set(subsystem, group)
  }
  for (const group of bySubsystem.values()) {
    group.sort(
      (a, b) =>
        (outDegree.get(b) ?? 0) - (outDegree.get(a) ?? 0) || a.localeCompare(b),
    )
    const representative = group[0]
    if (representative) chosen.add(representative)
  }
  return [...chosen].sort()
}

const allKeys = Object.keys(modules).sort()
const knownKeys = new Set(allKeys)
const graph = new Map(allKeys.map((key) => [key, runtimeImportsOf(key, knownKeys)]))
const sccs = computeSccs(allKeys, graph)
const acyclicKeys = sccs
  .filter((comp) => comp.length === 1 && !(graph.get(comp[0] ?? '') ?? []).includes(comp[0] ?? ''))
  .flat()
  .sort()
const cyclicSccs = sccs.filter((comp) => comp.length > 1)
const cyclicEntrypoints = cyclicSccs.flatMap((comp) =>
  selectSccEntrypoints(comp, graph),
)

describe('app modules', () => {
  it('finds the modules and partitions runtime SCCs cleanly', () => {
    expect(allKeys.length).toBeGreaterThan(40)
    expect(acyclicKeys.length + cyclicSccs.reduce((n, c) => n + c.length, 0)).toBe(
      allKeys.length,
    )
  })

  it('loads every acyclic module without error', async () => {
    vi.resetModules()
    for (const path of acyclicKeys) {
      await expect(modules[path]?.()).resolves.toBeDefined()
    }
  }, 30_000)

  it.each(cyclicEntrypoints)(
    '%s loads cleanly as a cyclic SCC entry point',
    async (path) => {
      vi.resetModules()
      await expect(modules[path]?.()).resolves.toBeDefined()
    },
    30_000,
  )

  it('resolves every remaining cyclic SCC module after entry-point checks', async () => {
    for (const comp of cyclicSccs) {
      for (const path of comp) {
        await expect(modules[path]?.()).resolves.toBeDefined()
      }
    }
  }, 30_000)
})
