/**
 * Local fuzzy matching used by the sidebar filter. It mirrors the ranking
 * rules of the server's `/documents/search` endpoint so results stay stable
 * online and offline.
 */
function normalizeSearchText(value: string): string {
  let normalized = ''
  let lastWasSpace = true
  for (const character of value.toLowerCase()) {
    if (/[\p{L}\p{N}]/u.test(character)) {
      normalized += character
      lastWasSpace = false
    } else if (!lastWasSpace) {
      normalized += ' '
      lastWasSpace = true
    }
  }
  return normalized.trim()
}

function fuzzyWordScore(haystack: string, needle: string): number | null {
  if (needle === '') return null
  if (haystack === needle) return 1200
  if (haystack.startsWith(needle)) {
    return 1000 - Array.from(haystack.slice(needle.length)).length
  }
  const index = haystack.indexOf(needle)
  if (index >= 0) return 800 - index * 2

  const haystackCharacters = Array.from(haystack)
  let cursor = 0
  let previous: number | null = null
  let gaps = 0
  for (const character of needle) {
    let found = -1
    for (let index = cursor; index < haystackCharacters.length; index += 1) {
      if (haystackCharacters[index] === character) {
        found = index
        break
      }
    }
    if (found < 0) return null
    cursor = found + 1
    if (previous !== null) gaps += Math.max(0, found - previous - 1)
    previous = found
  }
  const lengthPenalty = Math.max(
    0,
    haystackCharacters.length - Array.from(needle).length,
  )
  return Math.max(1, 600 - gaps * 6 - lengthPenalty)
}

export function fuzzyScore(field: string, query: string): number | null {
  const haystack = normalizeSearchText(field)
  const needle = normalizeSearchText(query)
  if (needle === '' || haystack === '') return null
  if (haystack === needle) return 1600
  if (haystack.startsWith(needle)) return 1400
  const index = haystack.indexOf(needle)
  if (index >= 0) return 1200 - index * 2

  const haystackWords = haystack.split(' ')
  const needleWords = needle.split(' ')
  if (needleWords.length > 1) {
    let total = 0
    for (const word of needleWords) {
      let best: number | null = null
      for (const candidate of haystackWords) {
        const score = fuzzyWordScore(candidate, word)
        if (score !== null && (best === null || score > best)) best = score
      }
      if (best === null) return null
      total += best
    }
    return Math.trunc(total / needleWords.length)
  }
  let best: number | null = null
  for (const candidate of haystackWords) {
    const score = fuzzyWordScore(candidate, needle)
    if (score !== null && (best === null || score > best)) best = score
  }
  return best
}
