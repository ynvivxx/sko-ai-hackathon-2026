import type { AnimalListItem, EventItem } from './api'

export const EVENT_LABELS: Record<string, string> = {
  movement: 'Перемещение', calving: 'Отёл', insemination: 'Осеменение',
  milk_test: 'Контрольная дойка', treatment: 'Лечение', vet_activity: 'Ветмероприятие', exit: 'Выбытие',
}

export const FIELD_LABELS: Record<string, string> = {
  INVENTORY_NUMBER: 'инвентарный номер', INJ: 'ИНЖ', MOTHER: 'мать', FATHER: 'отец', GROUP: 'группа',
  name: 'Кличка', breed: 'Порода', birth_date: 'Дата рождения', mother: 'Мать', father: 'Отец',
  current_group: 'Группа', status: 'Статус', inventory_number: 'Инвентарный номер', sex: 'Пол', inj: 'ИНЖ', origin: 'Происхождение',
}

export const NOT_SPECIFIED = 'Не указано'

export type AnimalChoice = Pick<AnimalListItem, 'id' | 'inventoryNumber' | 'name' | 'inj'>

export function animalChoiceLabel(animal?: AnimalChoice | null) {
  if (!animal) return 'Карточка недоступна'
  return [animal.inventoryNumber && '№ ' + animal.inventoryNumber, animal.name, animal.inj].filter(Boolean).join(' · ') || 'Животное без номера и клички'
}

export function dateLabel(value: string | null | undefined): string {
  if (!value) return 'Дата не указана'
  const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (calendarDate) return [calendarDate[3], calendarDate[2], calendarDate[1]].join('.')
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('ru-RU')
}

function recordedDateLabel(value: string) {
  const calendarDate = /^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(value.trim())?.[1]
  if (!calendarDate) return value
  const date = new Date(calendarDate + 'T00:00:00Z')
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== calendarDate) return value
  return dateLabel(calendarDate)
}

type EventField = readonly [label: string, keys: readonly string[], unit?: string, format?: (value: string) => string]
type NumericIssue = { field: string; rawValue: unknown; message?: string }

const milkFields = [
  ['Молоко', ['milk_kg', 'Milk (kg)'], 'кг'],
  ['Жир', ['fat_percent', 'Fat (%)'], '%'],
  ['Белок', ['protein_percent', 'Protein (%)'], '%'],
  ['Соматические клетки', ['scc', 'SCC (x1000/ml)'], 'тыс./мл'],
  ['Дней лактации', ['dim', 'DIM'], 'дн.'],
] as const satisfies readonly EventField[]

const eventFields: Record<string, readonly EventField[]> = {
  movement: [
    ['Из группы', ['from_group', 'Откуда', 'from']],
    ['В группу', ['to_group', 'Куда', 'to']],
    ['Основание', ['reason', 'Основание', 'Причина']],
  ],
  treatment: [
    ['Диагноз', ['diagnosis', 'Диагноз']],
    ['Препарат', ['drug', 'Препарат']],
    ['Доза', ['dose', 'Доза']],
    ['Способ введения', ['route', 'Способ введения']],
    ['Курс', ['duration_days', 'Курс, дн.'], 'дн.'],
    ['Ожидание по молоку', ['milk_withhold_days', 'Ожидание по молоку, дн.'], 'дн.'],
    ['Ветврач', ['Ветврач']],
  ],
  vet_activity: [
    ['Мероприятие', ['activity', 'Мероприятие']],
    ['Препарат / метод', ['drug_or_method', 'Препарат / метод']],
    ['Серия', ['series', 'Серия']],
    ['Результат', ['result', 'Результат']],
  ],
  insemination: [
    ['Бык', ['bull', 'Бык']],
    ['Техник', ['technician', 'Техник']],
    ['Дата УЗИ', ['pregnancy_check_date', 'Дата УЗИ'], undefined, recordedDateLabel],
    ['Результат проверки', ['pregnancy_result', 'Результат УЗИ']],
  ],
  calving: [
    ['Лактация', ['lactation_number', '№ лактации']],
    ['Ход отёла', ['Ход отёла']],
    ['Инв. № телёнка', ['calf_inventory_number', 'Инв. № телёнка']],
    ['Пол телёнка', ['calf_sex', 'Пол телёнка']],
    ['Вес телёнка', ['calf_weight_kg', 'Вес телёнка, кг'], 'кг'],
    ['Примечание', ['note', 'Примечание']],
  ],
  milk_test: milkFields,
  exit: [
    ['Вид выбытия', ['exit_type', 'Вид выбытия']],
    ['Причина', ['reason', 'Причина']],
    ['Живой вес', ['live_weight_kg', 'Живой вес, кг'], 'кг'],
    ['Акт', ['act_number', 'Акт №']],
  ],
}

export function eventNumericIssues(event: EventItem): NumericIssue[] {
  return Array.isArray(event.data?.numericIssues) ? event.data.numericIssues as NumericIssue[] : []
}

function fieldValue(event: EventItem, keys: readonly string[]) {
  const issue = eventNumericIssues(event).find(item => keys.includes(item.field))
  if (issue) return { issue }
  const data = event.data ?? {}
  const normalized = data.normalizedNumbers && typeof data.normalizedNumbers === 'object'
    ? data.normalizedNumbers as Record<string, unknown>
    : {}
  const normalizedKeys = keys.filter(key => Object.hasOwn(normalized, key))
  const candidates = normalizedKeys.length ? normalizedKeys.map(key => normalized[key]) : keys.map(key => data[key])
  const value = candidates.find(candidate => {
    if (typeof candidate === 'number') return Number.isFinite(candidate)
    return typeof candidate === 'string' && candidate.trim() !== ''
  })
  return { value }
}

export const MILK_COLUMNS = milkFields.map(([label, , unit]) => ({ label, unit }))

export function eventFieldLabel(type: string, field: string) {
  return (eventFields[type] ?? []).find(([, keys]) => keys.includes(field))?.[0] ?? 'Числовой показатель'
}

export function milkValues(event: EventItem) {
  return milkFields.map(([, keys]) => {
    const { issue, value } = fieldValue(event, keys)
    return {
      text: issue ? 'Требует проверки' : value === undefined ? NOT_SPECIFIED : typeof value === 'number' ? String(value).replace('.', ',') : String(value),
      issue,
      missing: !issue && value === undefined,
    }
  })
}

export function eventFacts(event: EventItem, includeMissing = false): Array<[string, string]> {
  return (eventFields[event.type] ?? []).flatMap(([label, keys, unit, format]) => {
    const { issue, value } = fieldValue(event, keys)
    if (issue) return [[label, 'Требует проверки']]
    if (value === undefined) return includeMissing ? [[label, NOT_SPECIFIED]] : []
    const text = typeof value === 'number' ? String(value).replace('.', ',') : String(value)
    return [[label, (format ? format(text) : text) + (unit ? ' ' + unit : '')]]
  })
}
