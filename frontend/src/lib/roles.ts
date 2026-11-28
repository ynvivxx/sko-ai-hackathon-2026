const eventTypes: Record<string, readonly string[]> = {
  zootechnician: ['movement', 'insemination', 'calving', 'milk_test', 'exit'],
  veterinarian: ['treatment', 'vet_activity'],
  operator: ['milk_test'],
}

export function eventTypesForRole(role?: string): readonly string[] {
  return eventTypes[role ?? ''] ?? []
}
