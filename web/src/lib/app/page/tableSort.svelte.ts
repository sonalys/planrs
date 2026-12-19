import type { TableSectionConfig } from '@/lib/models/types'
import { applyTableSort, type TableSortLookups } from '@/lib/table/tableSort'
import { getTableSort, isTableSorted } from '@/lib/table/tableSort.svelte'
import { referenceDisplayAccess } from '@/lib/app/core/access.svelte'
import { blockTableConfig } from './blockTables.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { referencesState } from './references.svelte'
import { tableDataState } from './tableData.svelte'

export function pageTableSortLookups(): TableSortLookups {
  return {
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  }
}

export function displayedTableConfig(
  sectionId?: string,
  config?: TableSectionConfig,
): TableSectionConfig {
  const targetSectionId = sectionId ?? tableDataState.tableSection?.id
  const base =
    config ??
    (targetSectionId
      ? blockTableConfig(targetSectionId)
      : tableDataState.tableConfig)
  if (!targetSectionId) return base
  return applyTableSort(
    base,
    getTableSort(targetSectionId),
    pageTableSortLookups(),
  )
}

export function isSectionTableSorted(
  sectionId?: string,
  config?: TableSectionConfig,
): boolean {
  const targetSectionId = sectionId ?? tableDataState.tableSection?.id
  if (!targetSectionId) return false
  const base = config ?? blockTableConfig(targetSectionId)
  return isTableSorted(targetSectionId, base.columns)
}
