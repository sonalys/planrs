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
  | 'map_anchor'
  | 'action'
  | 'plugin'

export type FlowPortVisualState = 'compatible' | 'incompatible' | 'active'
