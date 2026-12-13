/**
 * Shared build-time helpers for the service worker offline asset manifest,
 * version stamping, and pre-compression sidecars.
 */

export const SW_VERSION_PLACEHOLDER = '__PLANRS_BUILD_VERSION__'
export const PRECOMPRESS_MIN_BYTES = 1024

const PRECACHE_EXTENSION =
  /\.(m?js|css|wasm|json|svg|png|jpe?g|gif|webp|woff2?)$/
const PRECOMPRESS_EXTENSION = /\.(m?js|css|wasm|json|svg|html)$/
const OPTIONAL_DATA_ASSET = /(^|\/)data-[^/]+\.json$/

export interface OfflineAssetManifest {
  version: string
  assets: string[]
  optionalAssets: string[]
}

function normalizeAssetPath(fileName: string): string {
  const cleaned = fileName.replaceAll('\\', '/').replace(/^\/+/, '')
  return `/${cleaned}`
}

function isPrecompressedSidecar(fileName: string): boolean {
  return fileName.endsWith('.br') || fileName.endsWith('.gz')
}

function isOptionalRuntimeAsset(fileName: string): boolean {
  return OPTIONAL_DATA_ASSET.test(fileName)
}

function isPrecacheAsset(fileName: string): boolean {
  if (isPrecompressedSidecar(fileName)) return false
  if (fileName === 'sw-assets.json' || fileName === '/sw-assets.json') {
    return false
  }
  if (isOptionalRuntimeAsset(fileName)) return false
  return PRECACHE_EXTENSION.test(fileName)
}

/**
 * Builds the `sw-assets.json` payload from emitted Vite bundle filenames.
 * Excludes `.br`/`.gz` sidecars and optional runtime-cached datasets (such as
 * the emoji picker `data-*.json` bundle, which is recorded in `optionalAssets`
 * so SW cache pruning preserves current-build runtime cache hits while still
 * evicting stale versions from previous builds).
 */
export function buildOfflineAssetManifest(
  fileNames: Iterable<string>,
  version: string,
): OfflineAssetManifest {
  const assets: string[] = []
  const optionalAssets: string[] = []

  for (const rawName of fileNames) {
    const cleaned = rawName.replaceAll('\\', '/').replace(/^\/+/, '')
    if (isOptionalRuntimeAsset(cleaned) && !isPrecompressedSidecar(cleaned)) {
      optionalAssets.push(normalizeAssetPath(cleaned))
    } else if (isPrecacheAsset(cleaned)) {
      assets.push(normalizeAssetPath(cleaned))
    }
  }

  assets.sort()
  optionalAssets.sort()
  return { version, assets, optionalAssets }
}

/**
 * Whether a built file in `dist/` should receive `.br` and `.gz` pre-compressed
 * sidecars for `ServeDir::precompressed_br().precompressed_gzip()`.
 */
export function isPrecompressibleAsset(
  fileName: string,
  byteLength: number,
): boolean {
  if (byteLength < PRECOMPRESS_MIN_BYTES) return false
  if (isPrecompressedSidecar(fileName)) return false
  return PRECOMPRESS_EXTENSION.test(fileName)
}

/** Stamps the build version into the copied `dist/sw.js` source. */
export function stampServiceWorkerVersion(
  source: string,
  version: string,
): string {
  return source.replaceAll(SW_VERSION_PLACEHOLDER, version)
}
