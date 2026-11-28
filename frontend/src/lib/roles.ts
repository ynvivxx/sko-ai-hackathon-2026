const eventTypes: Record<string, readonly string[]> = {
  zootechnician: ['movement', 'insemination', 'calving', 'milk_test', 'exit'],
  veterinarian: ['treatment', 'vet_activity'],
  operator: ['milk_test'],
}

export function eventTypesForRole(role?: string): readonly string[] {
  return eventTypes[role ?? ''] ?? []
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
