/**
 * Graph-First hydration and header decompilation facade (`DR-0077`,
 * `FR-AUTO-237`): re-exports trigger header decoding and legacy/flow hydration.
 */

export { decompileHeader } from './flowDecompileCodec'
export { hydrateFlowGraph } from './flowLegacyHydrator'
