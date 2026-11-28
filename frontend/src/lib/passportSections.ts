import type { EventListResponse } from './api'

export const PASSPORT_TABS = [
  { key: 'overview', label: 'Обзор' },
  { key: 'milk', label: 'Молоко', types: ['milk_test'] },
  { key: 'reproduction', label: 'Воспроизводство', types: ['insemination', 'calving'] },
  { key: 'health', label: 'Здоровье', types: ['treatment', 'vet_activity'] },
  { key: 'movements', label: 'Перемещения', types: ['movement', 'exit'] },
  { key: 'all', label: 'Все события', types: [] },
] as const

export type PassportTab = typeof PASSPORT_TABS[number]
export type PassportEventTab = Exclude<PassportTab, { key: 'overview' }>

export function passportTab(value: string | null): PassportTab {
  return PASSPORT_TABS.find(tab => tab.key === value) ?? PASSPORT_TABS[0]
}

export function eventPageMatches(page: EventListResponse, types: readonly string[]): boolean {
  return types.length === 0 || page.items.every(event => types.includes(event.type))
}
