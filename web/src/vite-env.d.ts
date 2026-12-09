/// <reference types="vite/client" />

/**
 * Production build identifier injected by Vite (empty in development).
 * Matches `version` in `/sw-assets.json` and `BUILD_VERSION` in `/sw.js`.
 */
declare const __PLANRS_BUILD_VERSION__: string

/**
 * True only in Vite dev mode when `scripts/agent-env.sh` runs an ephemeral
 * local OTLP receiver (`PLANRS_AGENT_OTEL_URL`). Dead-code eliminated in
 * production builds (DR-0088).
 */
declare const __PLANRS_AGENT_OTEL__: boolean
