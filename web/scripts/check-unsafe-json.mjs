#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('../src', import.meta.url).pathname
const offenders = []
const pattern = /readJson<[^>\n]*\[\]>\s*\(/g

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      walk(path)
      continue
    }
    if (!/\.(ts|svelte)$/.test(entry.name) || /\.test\.ts$/.test(entry.name)) {
      continue
    }
    const source = readFileSync(path, 'utf8')
    source.split('\n').forEach((line, index) => {
      if (pattern.test(line)) {
        offenders.push(`${path}:${index + 1}: ${line.trim()}`)
      }
      pattern.lastIndex = 0
    })
  }
}

walk(root)

if (offenders.length > 0) {
  console.error(
    'Use readJsonArray for array-shaped caches; readJson<T[]> is an unchecked cast.',
  )
  for (const offender of offenders) console.error(`  ${offender}`)
  process.exit(1)
}

console.log('Cache reads are guarded.')
