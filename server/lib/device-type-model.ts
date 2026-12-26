export const BUILT_IN_DEVICE_TYPES = [
  { id: 'switch', label: 'Switch' },
  { id: 'switch_stack', label: 'Stacked switches', parentType: 'switch' },
  { id: 'router', label: 'Router' },
  { id: 'firewall', label: 'Firewall' },
  { id: 'server', label: 'Server' },
  { id: 'rack_shelf', label: 'Rack shelf' },
  { id: 'ap', label: 'Access point' },
  { id: 'endpoint', label: 'Endpoint' },
  { id: 'vm', label: 'Virtual machine' },
  { id: 'container', label: 'Container' },
  { id: 'patch_panel', label: 'Patch panel' },
  { id: 'brush_panel', label: 'Brush panel' },
  { id: 'blanking_panel', label: 'Blanking panel' },
  { id: 'storage', label: 'Storage' },
  { id: 'storage_enclosure', label: 'Storage enclosure', parentType: 'storage' },
  { id: 'pdu', label: 'PDU' },
  { id: 'ups', label: 'UPS' },
  { id: 'kvm', label: 'KVM' },
  { id: 'other', label: 'Other' },
] as const

export interface DeviceTypeSettings {
  custom: Array<{
    id: string
    label: string
    parentType?: string | null
    createdAt?: string
    updatedAt?: string
  }>
}

export const BUILT_IN_DEVICE_TYPE_IDS = new Set<string>(BUILT_IN_DEVICE_TYPES.map((type) => type.id))

export function normalizeDeviceTypeId(value: string) {
  let normalized = ''
  let pendingSeparator = false

  const appendSeparator = () => {
    pendingSeparator = normalized.length > 0
  }
  const appendCharacter = (character: string) => {
    if (pendingSeparator && normalized.length > 0) normalized += '_'
    normalized += character
    pendingSeparator = false
  }
  const appendWord = (word: string) => {
    appendSeparator()
    for (const character of word) appendCharacter(character)
    appendSeparator()
  }

  for (const character of value.trim().toLowerCase()) {
    const code = character.charCodeAt(0)
    const isAlphaNumeric =
      (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
    if (isAlphaNumeric) {
      appendCharacter(character)
    } else if (character === '&') {
      appendWord('and')
    } else if (character !== "'") {
      appendSeparator()
    }
    if (normalized.length >= 48) break
  }

  return normalized.slice(0, 48)
}

export function defaultDeviceTypeLabel(id: string) {
  return id
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function parseCustomDeviceTypes(value: unknown) {
  if (!Array.isArray(value)) return []

  const seen = new Set<string>()
  const custom: DeviceTypeSettings['custom'] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string') continue
    const id = normalizeDeviceTypeId(record.id)
    if (!id || BUILT_IN_DEVICE_TYPE_IDS.has(id) || seen.has(id)) continue
    const label = typeof record.label === 'string' && record.label.trim()
      ? record.label.trim().slice(0, 80)
      : defaultDeviceTypeLabel(id)
    const parentType =
      typeof record.parentType === 'string' && BUILT_IN_DEVICE_TYPE_IDS.has(normalizeDeviceTypeId(record.parentType))
        ? normalizeDeviceTypeId(record.parentType)
        : null
    custom.push({
      id,
      label,
      parentType,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : undefined,
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : undefined,
    })
    seen.add(id)
  }
  return custom
}

export function deviceTypeLineageFromParents(
  id: string,
  parentById: ReadonlyMap<string, string | null | undefined>,
) {
  const normalized = normalizeDeviceTypeId(id)
  const seen = new Set<string>()
  const lineage: string[] = []
  let current = normalized
  while (current && !seen.has(current)) {
    lineage.push(current)
    seen.add(current)
    const parent = parentById.get(current)
    if (!parent || parent === current) break
    current = normalizeDeviceTypeId(parent)
  }
  return lineage
}

export function deviceTypeBaseFromParents(id: string, parentById: ReadonlyMap<string, string | null | undefined>) {
  const normalized = normalizeDeviceTypeId(id)
  const lineage = deviceTypeLineageFromParents(normalized, parentById)
  const last = lineage.at(-1)
  const next = last ? parentById.get(last) : null
  return next && lineage.includes(normalizeDeviceTypeId(next))
    ? normalized
    : (last ?? normalized)
}
