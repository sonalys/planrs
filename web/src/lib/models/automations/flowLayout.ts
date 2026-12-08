/**
 * Graph-First visual flow layout barrel (`DR-0077`, `FR-AUTO-229`,
 * `FR-AUTO-231`, `FR-AUTO-237`): re-exports geometry constants/port layout
 * and container/DAG auto-layout functions.
 */

export {
  computeFlowLayout,
  computeTidyPositions,
  type FlowLayout,
  findFreeNodePosition,
} from './flowAutoLayout'
export {
  computeNodePorts,
  cubicBezierPath,
  FLOW_GRID_SIZE,
  GATE_HEADER_HEIGHT,
  GATE_NODE_HEIGHT,
  GATE_NODE_WIDTH,
  LOOP_ANCHOR_WIDTH,
  LOOP_HEADER_HEIGHT,
  LOOP_PORT_Y,
  NODE_HEADER_HEIGHT,
  NODE_HEIGHT,
  NODE_PAD_BOTTOM,
  NODE_PORT_Y,
  NODE_WIDTH,
  PORT_ROW_HEIGHT,
  snapToFlowGrid,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from './flowGeometry'
