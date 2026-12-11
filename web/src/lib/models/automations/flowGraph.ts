/**
 * Graph-First Visual Automation Flow barrel (`DR-0077`,
 * `FR-AUTO-229`–`FR-AUTO-237`): re-exports catalog definitions, localized
 * mutations, wire splicing, wire-drop creation, data pills, diagnostics, and
 * card summaries.
 */

export * from './flowCatalog'
export {
  availableDataPills,
  compatibleDataPillsForPort,
  type ValuePortCreateOption,
  valueCreateOptionsForPort,
} from './flowDataPills'
export {
  aggregatedProblemsForScope,
  type ErrorScope,
  errorHighlightsForGraph,
  errorScopeForProblem,
  graphProblems,
  isIncompleteProblem,
  mapProblemsToNodes,
  visibleFlowProblems,
} from './flowDiagnostics'
export {
  insertBridgeConditionBetween,
  insertStepOnEdge,
  insertableStepsBetween,
  insertableStepsForTypes,
} from './flowGraphInsertion'
export {
  addNode,
  canAddNodeKind,
  canConnectPorts,
  canMoveActionNode,
  canReachNode,
  connectNodes,
  connectPorts,
  convertFormulaToRules,
  createEmptyFlowGraph,
  disconnectEdge,
  flipFilterLoopEndPort,
  moveActionNode,
  removeMapPassInput,
  removeNode,
  renameMapPassInput,
  setLogicGateOp,
  setNodePosition,
  spawnConstantForPort,
  spawnValueForPort,
  tidyFlowLayout,
  updateNode,
} from './flowGraphMutations'
export {
  createNodeFromWireDrop,
  type DroppableStep,
  droppableStepsForPort,
  type FlowPaletteGroup,
} from './flowGraphWireDrop'
export { nodeSummary, summarizeMapListChain } from './flowSummaries'
export {
  buildFlowTraceOverlay,
  type FlowTraceOverlay,
  resolveTraceStepGates,
  type TraceGateValue,
} from './flowTraceOverlay'
