#!/usr/bin/env node
/**
 * `svelte-check --tsgo` writes each component's TypeScript form into
 * `.svelte-check/svelte/<path>/` (`++Name.svelte.ts` and `Name.d.svelte.ts`)
 * and type-checks that folder, but never removes the forms of a component
 * that was deleted. After a checkout or a rebase that deletes a component,
 * the stale forms still import what the deletion removed, and the check
 * fails on errors in code that no longer exists. This removes every cached
 * form whose `.svelte` source is gone, so the check sees the tree as it is.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const web = new URL('..', import.meta.url).pathname
const cache = join(web, '.svelte-check', 'svelte')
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

if (existsSync(cache)) {
  const removed = prune(cache)
  if (removed > 0) {
    console.log(`prune-svelte-check: removed ${removed} stale cached form(s)`)
  }
}
