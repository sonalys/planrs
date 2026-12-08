/**
 * Shared leaf types for automation flow node cards, loop containers, and ports.
 * Kept in a leaf module to prevent `FlowNodeCard.svelte <-> FlowPort.svelte` cycles.
 */

export interface FlowRemoteSelector {
  clientId: number
  name: string
  color: string
  avatar?: string
}

export type FlowCardCategory =
  | 'trigger'
  | 'formula'
  | 'value_source'
  | 'condition'
  | 'logic_gate'
  | 'transform'
  | 'loop'
  | 'loop_anchor'
  | 'map_anchor'
  | 'action'
  | 'plugin'

export type FlowPortVisualState = 'compatible' | 'incompatible' | 'active'
