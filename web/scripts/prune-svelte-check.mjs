#!/usr/bin/env node
/**
 * `svelte-check --tsgo --incremental` writes each component's TypeScript form
 * into `.svelte-check/svelte/<path>/` (`++Name.svelte.ts` and
 * `Name.d.svelte.ts`) and tracks them in `.svelte-check/manifest.json`, but
 * never removes the forms of a component that was deleted. After a checkout or
 * a rebase that deletes a component, the stale forms still import what the
 * deletion removed, and the check fails on errors in code that no longer
 * exists. This removes every cached form and manifest entry whose `.svelte`
 * source is gone, so incremental checks see the tree as it is.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'

const web = new URL('..', import.meta.url).pathname
const svelteCheckDir = join(web, '.svelte-check')
const cache = join(svelteCheckDir, 'svelte')
const manifestPath = join(svelteCheckDir, 'manifest.json')
const form = /^(?:\+\+)?(.+?)(?:\.d)?\.svelte\.ts$/

function prune(directory) {
  let removed = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      removed += prune(path)
      continue
    }
    const name = form.exec(entry.name)?.[1]
    if (name === undefined) {
      continue
    }
    const source = join(web, relative(cache, dirname(path)), `${name}.svelte`)
    if (!existsSync(source)) {
      rmSync(path)
      removed += 1
    }
  }
  return removed
}

function pruneManifest() {
  if (!existsSync(manifestPath)) {
    return 0
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!manifest || typeof manifest !== 'object' || !manifest.entries) {
      return 0
    }
    let removed = 0
    for (const [key, entry] of Object.entries(manifest.entries)) {
      const sourcePath =
        entry && typeof entry === 'object' && 'sourcePath' in entry
          ? entry.sourcePath
          : key
      if (
        typeof sourcePath === 'string' &&
        !existsSync(join(web, sourcePath))
      ) {
        delete manifest.entries[key]
        removed += 1
      }
    }
    if (removed > 0) {
      writeFileSync(manifestPath, JSON.stringify(manifest))
    }
    return removed
  } catch {
    rmSync(manifestPath, { force: true })
    return 1
  }
}

let removed = 0
if (existsSync(cache)) {
  removed += prune(cache)
}
const removedManifest = pruneManifest()
if (removed > 0 || removedManifest > 0) {
  console.log(
    `prune-svelte-check: removed ${removed} stale cached form(s) and ${removedManifest} manifest entry/entries`,
  )
}
