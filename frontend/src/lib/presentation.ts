import type { EventItem } from './api'

export const EVENT_LABELS: Record<string, string> = {
  movement: 'Перемещение', calving: 'Отёл', insemination: 'Осеменение',
  milk_test: 'Контрольная дойка', treatment: 'Лечение', vet_activity: 'Ветмероприятие', exit: 'Выбытие',
}
export const FIELD_LABELS: Record<string, string> = {
  INVENTORY_NUMBER: 'инвентарный номер', INJ: 'ИНЖ', MOTHER: 'мать', FATHER: 'отец', GROUP: 'группа',
  name: 'Кличка', breed: 'Порода', birth_date: 'Дата рождения', mother: 'Мать', father: 'Отец',
  current_group: 'Группа', status: 'Статус', inventory_number: 'Инвентарный номер',
}
export function dateLabel(value: string | null | undefined): string {
  if (!value) return 'Дата не указана'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('ru-RU')
}
export function eventFacts(event: EventItem): Array<[string, string]> {
  const data = event.data ?? {}
  const numericIssues = (Array.isArray(data.numericIssues) ? data.numericIssues : []) as Array<{ field: string; rawValue: unknown }>
  const numbers = data.normalizedNumbers && typeof data.normalizedNumbers === 'object'
    ? data.normalizedNumbers as Record<string, number | null> : {}
  const fields: Record<string, Array<[string, string[], string?]>> = {
    movement: [['Из группы', ['from_group', 'Откуда', 'from']], ['В группу', ['to_group', 'Куда', 'to']], ['Причина', ['reason', 'Причина']]],
    treatment: [['Диагноз', ['diagnosis', 'Диагноз']], ['Препарат', ['drug', 'Препарат']], ['Доза', ['dose', 'Доза']], ['Курс', ['duration_days', 'Курс, дн.'], 'дн.'], ['Ожидание по молоку', ['milk_withhold_days', 'Ожидание по молоку, дн.'], 'дн.']],
    vet_activity: [['Мероприятие', ['activity', 'Мероприятие']], ['Препарат / метод', ['drug_or_method', 'Препарат / метод']], ['Результат', ['result', 'Результат']]],
    insemination: [['Бык', ['bull', 'Бык']], ['Техник', ['technician', 'Техник']], ['Результат проверки', ['pregnancy_result', 'Результат УЗИ']]],
    calving: [['Лактация', ['lactation_number', '№ лактации']], ['Пол телёнка', ['calf_sex', 'Пол телёнка']], ['Вес телёнка', ['calf_weight_kg', 'Вес телёнка, кг'], 'кг'], ['Примечание', ['note', 'Примечание']]],
    milk_test: [['Молоко', ['milk_kg', 'Milk (kg)'], 'кг'], ['Жир', ['fat_percent', 'Fat (%)'], '%'], ['Белок', ['protein_percent', 'Protein (%)'], '%'], ['Соматические клетки', ['scc', 'SCC (x1000/ml)'], 'тыс./мл'], ['Дней лактации', ['dim', 'DIM']]],
    exit: [['Вид выбытия', ['exit_type', 'Вид выбытия']], ['Причина', ['reason', 'Причина']], ['Живой вес', ['live_weight_kg', 'Живой вес, кг'], 'кг']],
  }
  return (fields[event.type] ?? []).flatMap(([label, keys, unit]) => {
    const issue = numericIssues.find(item => keys.includes(item.field))
    if (issue) return [[label, `Требует проверки: «${String(issue.rawValue).slice(0, 120)}»`] as [string, string]]
    const value = keys.map(k => Object.hasOwn(numbers, k) ? numbers[k] : data[k]).find(v => v !== null && v !== undefined && String(v).trim() !== '')
    if (value === undefined) return []
    return [[label, `${String(value)}${unit ? ` ${unit}` : ''}`] as [string, string]]
  })
}
