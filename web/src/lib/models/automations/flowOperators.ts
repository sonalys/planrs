/**
 * Type-filtered condition, aggregation, math, date, and string operator
 * catalogs aligned 1:1 with `crates/planrs-automation/src/dsl/service/catalog.rs`.
 */

import type { DslType } from './automations'
import type {
  AggregateOp,
  AggregateOpSpec,
  ConditionOperator,
  DateOp,
  DateOpSpec,
  MathOp,
  MathOpSpec,
  OperatorSpec,
  StringOp,
  StringOpSpec,
} from './flowTypes'

// ---------------------------------------------------------------------------
// Type-filtered operator, math, date, string & aggregation catalogs
// (strictly aligned with `crates/planrs-automation/src/dsl/service/catalog.rs`)
// ---------------------------------------------------------------------------

const ALL_OPERATORS: Record<ConditionOperator, OperatorSpec> = {
  eq: {
    id: 'eq',
    label: 'equals',
    symbol: '==',
    takesRight: true,
    rightKind: 'same',
  },
  neq: {
    id: 'neq',
    label: 'does not equal',
    symbol: '!=',
    takesRight: true,
    rightKind: 'same',
  },
  gt: {
    id: 'gt',
    label: 'greater than',
    symbol: '>',
    takesRight: true,
    rightKind: 'same',
  },
  gte: {
    id: 'gte',
    label: 'greater or equal',
    symbol: '>=',
    takesRight: true,
    rightKind: 'same',
  },
  lt: {
    id: 'lt',
    label: 'less than',
    symbol: '<',
    takesRight: true,
    rightKind: 'same',
  },
  lte: {
    id: 'lte',
    label: 'less or equal',
    symbol: '<=',
    takesRight: true,
    rightKind: 'same',
  },
  contains: {
    id: 'contains',
    label: 'contains',
    symbol: 'contains',
    takesRight: true,
    rightKind: 'text',
  },
  starts_with: {
    id: 'starts_with',
    label: 'starts with',
    symbol: 'starts_with',
    takesRight: true,
    rightKind: 'text',
  },
  ends_with: {
    id: 'ends_with',
    label: 'ends with',
    symbol: 'ends_with',
    takesRight: true,
    rightKind: 'text',
  },
  is_empty: {
    id: 'is_empty',
    label: 'is empty',
    symbol: 'is_empty',
    takesRight: false,
  },
  is_set: {
    id: 'is_set',
    label: 'is not empty',
    symbol: 'is_set',
    takesRight: false,
  },
  is_true: {
    id: 'is_true',
    label: 'equals true',
    symbol: '== true',
    takesRight: false,
  },
  is_false: {
    id: 'is_false',
    label: 'equals false',
    symbol: '== false',
    takesRight: false,
  },
  list_contains: {
    id: 'list_contains',
    label: 'contains',
    symbol: 'contains',
    takesRight: true,
    rightKind: 'item',
  },
  list_any: {
    id: 'list_any',
    label: 'any item matches',
    symbol: 'any',
    takesRight: false,
  },
  list_all: {
    id: 'list_all',
    label: 'all items match',
    symbol: 'all',
    takesRight: false,
  },
}

const DATE_OPERATORS: readonly OperatorSpec[] = [
  {
    id: 'eq',
    label: 'equals',
    symbol: '==',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'neq',
    label: 'does not equal',
    symbol: '!=',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'gt',
    label: 'after',
    symbol: '>',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'gte',
    label: 'on or after',
    symbol: '>=',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'lt',
    label: 'before',
    symbol: '<',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'lte',
    label: 'on or before',
    symbol: '<=',
    takesRight: true,
    rightKind: 'same',
  },
]

/**
 * Returns only operators valid for `type`, making type-mismatched conditions
 * impossible (`FR-AUTO-230`, `FR-AUTO-236`). `is_empty` / `is_set` are offered
 * only on emptyable container/text types (`string`, `url`, `color`, `list`,
 * `dict`, `any`), never on `integer`, `float`, `duration`, `boolean`, `time`,
 * `user`, `reference`, `coordinates`, or `record`.
 */
export function operatorsForType(type: DslType): readonly OperatorSpec[] {
  switch (type.type) {
    case 'boolean':
      return [ALL_OPERATORS.is_true, ALL_OPERATORS.is_false]
    case 'integer':
    case 'float':
    case 'duration':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.gt,
        ALL_OPERATORS.gte,
        ALL_OPERATORS.lt,
        ALL_OPERATORS.lte,
      ]
    case 'time':
      return DATE_OPERATORS
    case 'string':
    case 'url':
    case 'color':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.contains,
        ALL_OPERATORS.starts_with,
        ALL_OPERATORS.ends_with,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
    case 'list':
      return [
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
        ALL_OPERATORS.list_contains,
      ]
    case 'dict':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
    case 'user':
    case 'reference':
    case 'coordinates':
    case 'record':
      return [ALL_OPERATORS.eq, ALL_OPERATORS.neq]
    case 'nothing':
      return []
    default:
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.gt,
        ALL_OPERATORS.gte,
        ALL_OPERATORS.lt,
        ALL_OPERATORS.lte,
        ALL_OPERATORS.contains,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
  }
}

export function operatorSpec(
  op: ConditionOperator,
  leftType: DslType = { type: 'any' },
): OperatorSpec {
  return (
    operatorsForType(leftType).find((spec) => spec.id === op) ??
    ALL_OPERATORS[op]
  )
}

const AGGREGATE_SPECS: Record<AggregateOp, AggregateOpSpec> = {
  sum: {
    id: 'sum',
    label: 'Sum',
    about: 'Add all values in the column',
    resultType: (item) =>
      item.type === 'integer'
        ? { type: 'integer' }
        : item.type === 'duration'
          ? { type: 'duration' }
          : { type: 'float' },
  },
  avg: {
    id: 'avg',
    label: 'Average',
    about: 'Arithmetic mean of non-empty values',
    resultType: (item) =>
      item.type === 'duration' ? { type: 'duration' } : { type: 'float' },
  },
  min: {
    id: 'min',
    label: 'Minimum',
    about: 'Smallest (or earliest) value',
    resultType: (item) => item,
  },
  max: {
    id: 'max',
    label: 'Maximum',
    about: 'Largest (or latest) value',
    resultType: (item) => item,
  },
  median: {
    id: 'median',
    label: 'Median',
    about: 'Middle value of the column',
    resultType: (item) =>
      item.type === 'duration' ? { type: 'duration' } : { type: 'float' },
  },
  percentile: {
    id: 'percentile',
    label: 'Percentile',
    about: 'Value at the given percentile (0–100)',
    param: {
      name: 'Percentile',
      kind: 'number',
      defaultValue: 90,
      placeholder: '90',
    },
    resultType: (item) =>
      item.type === 'duration' ? { type: 'duration' } : { type: 'float' },
  },
  count: {
    id: 'count',
    label: 'Count',
    about: 'Number of items',
    resultType: () => ({ type: 'integer' }),
  },
  unique: {
    id: 'unique',
    label: 'Unique values',
    about: 'Remove duplicate values',
    resultType: (item) => ({ type: 'list', item }),
  },
  join: {
    id: 'join',
    label: 'Join as text',
    about: 'Combine text values with a separator',
    param: {
      name: 'Separator',
      kind: 'string',
      defaultValue: ', ',
      placeholder: ', ',
    },
    resultType: () => ({ type: 'string' }),
  },
  first: {
    id: 'first',
    label: 'First item',
    about: 'First value in the list',
    resultType: (item) => item,
  },
  last: {
    id: 'last',
    label: 'Last item',
    about: 'Last value in the list',
    resultType: (item) => item,
  },
  sort: {
    id: 'sort',
    label: 'Sorted',
    about: 'Sort values ascending',
    resultType: (item) => ({ type: 'list', item }),
  },
  reverse: {
    id: 'reverse',
    label: 'Reversed',
    about: 'Reverse list order',
    resultType: (item) => ({ type: 'list', item }),
  },
  take: {
    id: 'take',
    label: 'First N items',
    about: 'Keep the first N values',
    param: {
      name: 'Count',
      kind: 'number',
      defaultValue: 5,
      placeholder: '5',
    },
    resultType: (item) => ({ type: 'list', item }),
  },
  all: {
    id: 'all',
    label: 'All true',
    about: 'True when every item is checked / truthy',
    resultType: () => ({ type: 'boolean' }),
  },
  any: {
    id: 'any',
    label: 'Any true',
    about: 'True when at least one item is checked / truthy',
    resultType: () => ({ type: 'boolean' }),
  },
}

/** Returns only aggregation/list operations valid for a column or list item type (FR-AUTO-227). */
export function aggregateOpsForType(
  itemType: DslType,
): readonly AggregateOpSpec[] {
  switch (itemType.type) {
    case 'integer':
    case 'float':
    case 'duration':
      return [
        AGGREGATE_SPECS.sum,
        AGGREGATE_SPECS.avg,
        AGGREGATE_SPECS.min,
        AGGREGATE_SPECS.max,
        AGGREGATE_SPECS.median,
        AGGREGATE_SPECS.percentile,
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.unique,
        AGGREGATE_SPECS.sort,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
      ]
    case 'time':
      return [
        { ...AGGREGATE_SPECS.min, label: 'Earliest (Min)' },
        { ...AGGREGATE_SPECS.max, label: 'Latest (Max)' },
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.sort,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
      ]
    case 'boolean':
      return [AGGREGATE_SPECS.all, AGGREGATE_SPECS.any, AGGREGATE_SPECS.count]
    case 'string':
    case 'url':
    case 'color':
      return [
        AGGREGATE_SPECS.join,
        AGGREGATE_SPECS.unique,
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
        AGGREGATE_SPECS.sort,
        AGGREGATE_SPECS.reverse,
        AGGREGATE_SPECS.take,
      ]
    case 'record':
      return [
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
        AGGREGATE_SPECS.reverse,
        AGGREGATE_SPECS.take,
      ]
    default:
      return [
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.sum,
        AGGREGATE_SPECS.avg,
        AGGREGATE_SPECS.min,
        AGGREGATE_SPECS.max,
        AGGREGATE_SPECS.unique,
        AGGREGATE_SPECS.join,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
      ]
  }
}

export function aggregateOpSpec(op: AggregateOp): AggregateOpSpec {
  return AGGREGATE_SPECS[op]
}

const MATH_OP_SPECS: Record<MathOp, MathOpSpec> = {
  add: {
    id: 'add',
    label: 'Add (+)',
    shortLabel: 'Add',
    symbol: '+',
    about: 'Add two numbers',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  sub: {
    id: 'sub',
    label: 'Subtract (−)',
    shortLabel: 'Subtract',
    symbol: '-',
    about: 'Subtract one number from another',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  mul: {
    id: 'mul',
    label: 'Multiply (×)',
    shortLabel: 'Multiply',
    symbol: '*',
    about: 'Multiply two numbers',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  div: {
    id: 'div',
    label: 'Divide (÷)',
    shortLabel: 'Divide',
    symbol: '/',
    about: 'Divide two numbers',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  round: {
    id: 'round',
    label: 'Round',
    shortLabel: 'Round',
    symbol: 'round',
    about: 'Round to the nearest int',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  floor: {
    id: 'floor',
    label: 'Round down (Floor)',
    shortLabel: 'Round down',
    symbol: 'floor',
    about: 'Largest int at most the value',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  ceil: {
    id: 'ceil',
    label: 'Round up (Ceil)',
    shortLabel: 'Round up',
    symbol: 'ceil',
    about: 'Smallest int at least the value',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  abs: {
    id: 'abs',
    label: 'Absolute value',
    shortLabel: 'Absolute value',
    symbol: 'abs',
    about: 'Number without its sign',
    arity: 'unary',
    resultType: (t) =>
      t.type === 'integer'
        ? { type: 'integer' }
        : t.type === 'duration'
          ? { type: 'duration' }
          : { type: 'float' },
  },
  clamp: {
    id: 'clamp',
    label: 'Clamp (min–max)',
    shortLabel: 'Clamp',
    symbol: 'clamp',
    about: 'Keep the number between two bounds',
    arity: 'ternary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
}

export function mathOpsForType(type: DslType): readonly MathOpSpec[] {
  if (type.type === 'integer' || type.type === 'float' || type.type === 'any') {
    return [
      MATH_OP_SPECS.add,
      MATH_OP_SPECS.sub,
      MATH_OP_SPECS.mul,
      MATH_OP_SPECS.div,
      MATH_OP_SPECS.round,
      MATH_OP_SPECS.floor,
      MATH_OP_SPECS.ceil,
      MATH_OP_SPECS.abs,
      MATH_OP_SPECS.clamp,
    ]
  }
  if (type.type === 'duration') {
    return [MATH_OP_SPECS.abs]
  }
  return []
}

export function mathOpSpec(op: MathOp): MathOpSpec {
  return MATH_OP_SPECS[op]
}

const DATE_OP_SPECS: Record<DateOp, DateOpSpec> = {
  add_days: {
    id: 'add_days',
    label: 'Add days',
    about: 'Move a date forward by whole days',
    takesAmount: true,
    resultType: { type: 'time' },
  },
  sub_days: {
    id: 'sub_days',
    label: 'Subtract days',
    about: 'Move a date back by whole days',
    takesAmount: true,
    resultType: { type: 'time' },
  },
  add_hours: {
    id: 'add_hours',
    label: 'Add hours',
    about: 'Move a date/time forward by hours',
    takesAmount: true,
    resultType: { type: 'time' },
  },
  since_now: {
    id: 'since_now',
    label: 'Time since',
    about: 'Duration elapsed since this date/time',
    takesAmount: false,
    resultType: { type: 'duration' },
  },
  format: {
    id: 'format',
    label: 'Format date as text',
    shortLabel: 'Format date',
    about: 'Format the date using a layout string',
    takesAmount: false,
    resultType: { type: 'string' },
  },
}

export function dateOpsForType(type: DslType): readonly DateOpSpec[] {
  if (type.type === 'time' || type.type === 'any') {
    return [
      DATE_OP_SPECS.add_days,
      DATE_OP_SPECS.sub_days,
      DATE_OP_SPECS.add_hours,
      DATE_OP_SPECS.since_now,
      DATE_OP_SPECS.format,
    ]
  }
  return []
}

export function dateOpSpec(op: DateOp): DateOpSpec {
  return DATE_OP_SPECS[op]
}

const STRING_OP_SPECS: Record<StringOp, StringOpSpec> = {
  trim: {
    id: 'trim',
    label: 'Trim spaces',
    about: 'Remove leading and trailing spaces',
    resultType: { type: 'string' },
  },
  lower: {
    id: 'lower',
    label: 'Lowercase',
    about: 'Convert text to lowercase',
    resultType: { type: 'string' },
  },
  upper: {
    id: 'upper',
    label: 'Uppercase',
    about: 'Convert text to uppercase',
    resultType: { type: 'string' },
  },
  length: {
    id: 'length',
    label: 'Character length',
    about: 'Count the number of characters in the text',
    resultType: { type: 'integer' },
  },
}

export function stringOpsForType(type: DslType): readonly StringOpSpec[] {
  if (
    type.type === 'string' ||
    type.type === 'url' ||
    type.type === 'color' ||
    type.type === 'any'
  ) {
    return [
      STRING_OP_SPECS.trim,
      STRING_OP_SPECS.lower,
      STRING_OP_SPECS.upper,
      STRING_OP_SPECS.length,
    ]
  }
  return []
}

export function stringOpSpec(op: StringOp): StringOpSpec {
  return STRING_OP_SPECS[op]
}
