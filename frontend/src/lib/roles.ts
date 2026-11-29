const eventTypes: Record<string, readonly string[]> = {
  zootechnician: ['movement', 'insemination', 'calving', 'milk_test', 'exit'],
  veterinarian: ['treatment', 'vet_activity'],
  operator: ['milk_test'],
}

export function eventTypesForRole(role?: string): readonly string[] {
  return eventTypes[role ?? ''] ?? []
}

export function eventActionLabel(role?: string): string {
  if (role === 'operator') return 'Записать дойку'
  if (role === 'veterinarian') return 'Внести ветзапись'
  return 'Добавить событие'
}

export function sexCategory(sex?: string | null) {
  const value = (sex ?? '').trim().toLowerCase()
  if (['бычок','бык','самец','male','m'].includes(value)) return 'male'
  if (['тёлка','телка','тёлочка','телочка','корова','самка','female','f'].includes(value)) return 'female'
  return 'unknown'
}

export function eventTypesForAnimal(role?: string, sex?: string | null) {
  return eventTypesForRole(role).filter(type => sexCategory(sex) !== 'male' || !['milk_test','insemination','calving'].includes(type))
}

export function canChangeEvent(role: string | undefined, event: {
  type: string
  source?: { kind: string } | null
  recordStatus?: string
  version?: number
}) {
  return event.source?.kind === 'manual' && event.recordStatus === 'active'
    && typeof event.version === 'number' && Number.isInteger(event.version) && event.version > 0
    && eventTypesForRole(role).includes(event.type)
}
