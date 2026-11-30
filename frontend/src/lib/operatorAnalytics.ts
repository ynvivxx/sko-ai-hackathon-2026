import type { EventItem, LactationResponse } from './api'

export const OPERATOR_ANALYTICS_PATH = '/operator/analytics'
const controlParameters = ['view', 'search', 'offset', 'as_of', 'date_from', 'date_to', 'import_id', 'animalId', 'metric', 'days', 'details', 'day', 'detail_offset'] as const
export const operatorRefreshOptions = {
  staleTime: 0,
  refetchInterval: 15_000,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: 'always',
  refetchOnMount: 'always',
} as const

function controlQuery(source: URLSearchParams) {
  const query = new URLSearchParams()
  for (const key of controlParameters) {
    const value = source.get(key)
    if (value) query.set(key, value)
  }
  return query
}

export function operatorControlReturn(value: string | null, resetSelection = false) {
  if (value === null) return undefined
  const query = controlQuery(new URLSearchParams(value))
  return operatorScreenUrl(OPERATOR_ANALYTICS_PATH, resetSelection ? resetOperatorRegistryPage(query) : query)
}

function operatorScreenUrl(path: string, params: URLSearchParams) {
  return path + (params.size ? '?' + params : '')
}

export function operatorPassportUrl(params: URLSearchParams, animalId: string, tab: 'milk' | 'health', restrictionAt?: string, cutoff?: string) {
  const passport = new URLSearchParams({ animalId, tab })
  const date = restrictionAt?.slice(0, 10) || cutoff || params.get('date_to') || params.get('as_of')
  const importId = params.get('import_id')
  if (date) passport.set('as_of', date)
  if (importId) passport.set('import_id', importId)
  if (tab === 'health' && restrictionAt) {
    passport.set('milk_at', restrictionAt)
  }
  const back = controlQuery(params)
  back.set('animalId', animalId)
  passport.set('control', back.toString())
  return operatorScreenUrl('/animals', passport)
}

export function resetOperatorRegistryPage(params: URLSearchParams) {
  const next = new URLSearchParams(params)
  for (const key of ['offset', 'animalId', 'tab', 'event_offset', 'lactation', 'lactation_offset', 'history', 'control', 'milk_at']) next.delete(key)
  return next
}

export function currentOperatorRegistryUrl(path: '/animals' | typeof OPERATOR_ANALYTICS_PATH, params: URLSearchParams) {
  const next = resetOperatorRegistryPage(params)
  next.delete('import_id')
  return operatorScreenUrl(path, next)
}

export function operatorChartUrl(params: URLSearchParams) {
  const next = resetOperatorRegistryPage(params)
  for (const key of ['view', 'search', 'date_from', 'date_to']) next.delete(key)
  return operatorScreenUrl(OPERATOR_ANALYTICS_PATH, next)
}

export function operatorListUrl(params: URLSearchParams, view: 'attention' | 'restricted') {
  const next = resetOperatorRegistryPage(params)
  for (const key of ['search', 'as_of', 'date_from', 'date_to']) next.delete(key)
  next.set('view', view)
  return operatorScreenUrl(OPERATOR_ANALYTICS_PATH, next)
}

export const operatorPeriodPresets = [
  { key: 'week', label: 'Неделя', months: 0 },
  { key: 'month', label: 'Месяц', months: 1 },
  { key: 'quarter', label: '3 месяца', months: 3 },
  { key: 'year', label: '1 год', months: 12 },
  { key: 'fiveYears', label: '5 лет', months: 60 },
] as const

export function operatorFarmToday(now = new Date()) {
  return new Date(now.getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

export function recentOperatorPeriod(preset: typeof operatorPeriodPresets[number], now = new Date()) {
  const to = operatorFarmToday(now)
  const from = new Date(to + 'T00:00:00Z')
  const day = from.getUTCDate()
  if (preset.months === 0) {
    from.setUTCDate(day - 6)
  } else {
    from.setUTCMonth(from.getUTCMonth() - preset.months, 1)
    const lastDay = new Date(from.getTime())
    lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0)
    from.setUTCDate(Math.min(day, lastDay.getUTCDate()))
  }
  return { from: from.toISOString().slice(0, 10), to }
}

type Reading = { value: number | null; status: 'valid' | 'missing' | 'invalid' }
type Metric = 'milk' | 'scc'
type LactationItem = LactationResponse['items'][number]

export type MilkPoint = {
  date: string
  dim: number | null
  duplicate: boolean
  events: EventItem[]
  milk: Reading
  scc: Reading
}

export const OPERATOR_REFERENCE = {
  previousReadings: 4,
  minimumReadings: 3,
  maximumDimGap: null as number | null,
}

const chartDays = 7
const sccKeys = ['scc', 'SCC (x1000/ml)']
const milkKeys = ['milk_kg', 'Milk (kg)']

function numericIssue(event: EventItem, keys: string[]) {
  const issues: unknown = event.data.numericIssues
  return Array.isArray(issues) && issues.some(item => item && keys.includes(item.field))
}

function reading(value: unknown, invalid = false): Reading {
  if (invalid) return { value: null, status: 'invalid' }
  if (value == null || (typeof value === 'string' && !value.trim())) return { value: null, status: 'missing' }
  const number = typeof value === 'string' && /^\d+(?:[.,]\d+)?$/.test(value.trim())
    ? Number(value.trim().replace(',', '.')) : value
  return typeof number === 'number' && Number.isFinite(number) && number >= 0
    ? { value: number, status: 'valid' } : { value: null, status: 'invalid' }
}

function sccReading(event: EventItem) {
  const normalized = event.data.normalizedNumbers
  for (const key of sccKeys) {
    if (normalized && typeof normalized === 'object' && Object.hasOwn(normalized, key)) {
      return reading((normalized as Record<string, unknown>)[key], numericIssue(event, sccKeys))
    }
  }
  const rawKey = sccKeys.find(key => Object.hasOwn(event.data, key))
  return reading(rawKey ? event.data[rawKey] : null, numericIssue(event, sccKeys))
}

function calendarDay(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const instant = new Date(value + 'T00:00:00Z')
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === value
}

function measurementReference(points: MilkPoint[], metric: Metric, rules: typeof OPERATOR_REFERENCE) {
  const comparable = points.flatMap(point => {
    const value = point[metric].value
    return value === null ? [] : [{ date: point.date, dim: point.dim, value }]
  })
  const latest = comparable[0]
  if (!latest) return null
  const earlier = comparable.slice(1).filter(point => rules.maximumDimGap === null
    || (point.dim !== null && latest.dim !== null && latest.dim - point.dim <= rules.maximumDimGap))
  const base = earlier.slice(0, rules.previousReadings).reverse()
  const ordered = base.map(point => point.value).sort((a, b) => a - b)
  const middle = Math.floor(ordered.length / 2)
  const median = base.length < rules.minimumReadings ? null
    : ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2
  const difference = median === null ? null : latest.value - median
  const percent = difference !== null && median ? difference / median * 100 : null
  return { latest, previous: comparable[1], base, median, difference, percent, minimumReadings: rules.minimumReadings }
}

// The lactations API assigns periods, resolves duplicate dates, and scopes the response to the requested import.
export function describeOperatorMilkHistory(items: LactationItem[], period: string, asOf: string, rules = OPERATOR_REFERENCE) {
  const issues = { ambiguous: 0, duplicateDates: 0, invalidMilk: 0, invalidScc: 0 }
  const dates = new Map<string, LactationItem[]>()
  for (const item of items) {
    const { event } = item
    if (event.type !== 'milk_test' || event.recordStatus !== 'active' || event.resolutionStatus !== 'resolved') continue
    if (!event.date || !calendarDay(event.date) || item.reason || period === 'unassigned') {
      issues.ambiguous++
      continue
    }
    if (event.date < period || event.date > asOf) continue
    const dateItems = dates.get(event.date) ?? []
    dateItems.push(item)
    dates.set(event.date, dateItems)
  }
  const points = [...dates].sort(([a], [b]) => b.localeCompare(a)).map(([date, dateItems]): MilkPoint => {
    const item = dateItems[0]
    const duplicate = dateItems.length > 1 || item.metricStatus === 'duplicate_date'
    if (duplicate) {
      issues.duplicateDates++
      return { date, duplicate, dim: null, events: dateItems.map(row => row.event), milk: reading(null), scc: reading(null) }
    }
    const milk = reading(item.milkKg, item.metricStatus === 'invalid' || numericIssue(item.event, milkKeys))
    const scc = sccReading(item.event)
    if (milk.status === 'invalid') issues.invalidMilk++
    if (scc.status === 'invalid') issues.invalidScc++
    return { date, duplicate, dim: item.calculatedDim, events: [item.event], milk, scc }
  })
  return {
    chart: points.slice(0, chartDays).reverse(),
    milk: measurementReference(points, 'milk', rules),
    scc: measurementReference(points, 'scc', rules),
    issues,
  }
}

// Analytics always starts at the newest records, independently of the table's current page.
export async function loadOperatorLactation(readPage: (offset: number) => Promise<LactationResponse>) {
  const first = await readPage(0)
  const items = [...first.items]
  const seen = new Set(items.map(row => row.event.id))
  if (first.offset !== 0 || seen.size !== items.length || items.length > first.total) {
    throw new Error('Контрольные дойки обновились. Повторите загрузку.')
  }
  while (items.length < first.total) {
    const next = await readPage(items.length)
    if (!next.items.length || next.offset !== items.length || next.total !== first.total
      || next.asOfDate !== first.asOfDate || next.importId !== first.importId
      || next.selectedPeriodId !== first.selectedPeriodId || next.animalId !== first.animalId
      || items.length + next.items.length > first.total) {
      throw new Error('Контрольные дойки обновились. Повторите загрузку.')
    }
    for (const row of next.items) {
      if (seen.has(row.event.id)) throw new Error('Контрольные дойки обновились. Повторите загрузку.')
      seen.add(row.event.id)
      items.push(row)
    }
  }
  return { ...first, items }
}
