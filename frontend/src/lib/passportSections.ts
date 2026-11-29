import type { EventListResponse } from './api'

export const PASSPORT_TABS = [
  { key: 'overview', label: 'Обзор' },
  { key: 'reproduction', label: 'Воспроизводство', types: ['insemination', 'calving'] },
  { key: 'milk', label: 'Молоко', types: ['milk_test'] },
  { key: 'health', label: 'Здоровье', types: ['treatment', 'vet_activity'] },
  { key: 'movements', label: 'Перемещения', types: ['movement', 'exit'] },
  { key: 'all', label: 'Все события', types: [] },
] as const

export type PassportTab = typeof PASSPORT_TABS[number]
export type PassportEventTab = Exclude<PassportTab, { key: 'overview' }>

export function passportTabs(male = false): readonly PassportTab[] {
  return male ? PASSPORT_TABS.filter(tab => tab.key !== 'milk' && tab.key !== 'reproduction') : PASSPORT_TABS
}

export function passportTab(value: string | null, male = false): PassportTab {
  return passportTabs(male).find(tab => tab.key === value) ?? PASSPORT_TABS[0]
}

export const maleSexReviewTypes: readonly string[] = ['milk_test', 'insemination', 'calving']

export function eventPageMatches(page: EventListResponse, types: readonly string[]): boolean {
  return types.length === 0 || page.items.every(event => types.includes(event.type))
}
