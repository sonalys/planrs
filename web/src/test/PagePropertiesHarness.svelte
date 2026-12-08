<script lang="ts">
  import { tick } from 'svelte'
  import PageProperties from '@/lib/components/properties/PageProperties.svelte'
  import { parsePropertyValue, type PropertyType } from '@/lib/models/page/properties'

  /*
   * Owns the state the page keeps for the properties table, so tests can
   * follow a draft through being added and a row through being edited.
   */
  interface Props {
    initial?: Record<string, unknown>
    onadd?: (name: string, value: unknown) => void
    canWrite?: boolean
    onarrow?: (from: HTMLElement, direction: -1 | 1) => boolean
  }

  let { initial = {}, onadd, canWrite = true, onarrow }: Props = $props()

  // svelte-ignore state_referenced_locally
  let properties = $state<Record<string, unknown>>({ ...initial })
  let editingProperty = $state<string | null>(null)
  let propertyNameDraft = $state('')
  let newPropertyName = $state('')
  let newPropertyType = $state<PropertyType>('string')
  let newPropertyValue = $state('')
  let newPropertyReference = $state<unknown>(null)

  async function addPageProperty(): Promise<void> {
    const name = newPropertyName.trim()
    if (name === '' || name === 'title' || name in properties) return
    let value: unknown
    try {
      value =
        newPropertyType === 'reference'
          ? newPropertyReference
          : parsePropertyValue(newPropertyType, newPropertyValue)
    } catch {
      return
    }
    await tick()
    properties[name] = { type: newPropertyType, value }
    onadd?.(name, properties[name])
    newPropertyName = ''
    newPropertyValue = ''
    newPropertyReference = null
    newPropertyType = 'string'
  }
</script>

<PageProperties
  bind:propertyNameDraft
  bind:newPropertyName
  bind:newPropertyType
  bind:newPropertyValue
  bind:newPropertyReference
  properties={Object.entries(properties).map(([name, value]) => ({
    key: name,
    name,
    value,
  }))}
  pageCanWrite={canWrite}
  propertiesOpen
  {editingProperty}
  linkOptions={[
    { id: 'doc-1', title: 'Roadmap' },
    { id: 'doc-2', title: 'Release notes' },
  ]}
  propertyUserOptions={[]}
  propertyDocumentOptions={[]}
  referenceValues={{}}
  onOpenDocument={() => {}}
  onOpenUser={() => {}}
  loadReferenceTarget={async () => ({ properties: [], sections: [] })}
  toggleProperties={() => {}}
  beginPropertyRowEdit={() => {}}
  handlePropertyRowFocusOut={() => {}}
  finishPropertyEdit={() => {
    editingProperty = null
    propertyNameDraft = ''
  }}
  renamePageProperty={async () => {}}
  changePropertyType={async () => {}}
  savePropertyValue={async (key, value) => {
    properties[key] = value
    return true
  }}
  confirmRemovePageProperty={() => {}}
  startPropertyEdit={async (name) => {
    if (!canWrite) return
    editingProperty = name
    propertyNameDraft = name
    // Focus the value as the page does (`startPropertyEdit`).
    await tick()
    const shell = document.querySelector<HTMLElement>(
      `[data-property-editor="${CSS.escape(name)}"]`,
    )
    ;(
      shell?.querySelector<HTMLElement>(
        'input:not([readonly]), select, textarea',
      ) ?? shell?.querySelector<HTMLElement>('button')
    )?.focus()
  }}
  {addPageProperty}
  {onarrow}
/>
