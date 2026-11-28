export type EventField = { key: string; label: string; type?: 'number' | 'date'; required?: boolean }
export const EVENT_FIELDS: Record<string, EventField[]> = {
  movement: [{ key: 'from_group', label: 'Из группы (если известно)' }, { key: 'to_group', label: 'В группу', required: true }, { key: 'reason', label: 'Причина' }],
  treatment: [{ key: 'diagnosis', label: 'Диагноз', required: true }, { key: 'drug', label: 'Препарат' }, { key: 'dose', label: 'Доза' }, { key: 'route', label: 'Способ введения' }, { key: 'duration_days', label: 'Курс, дней', type: 'number' }, { key: 'milk_withhold_days', label: 'Ожидание по молоку, дней', type: 'number' }],
  vet_activity: [{ key: 'activity', label: 'Мероприятие', required: true }, { key: 'drug_or_method', label: 'Препарат или метод' }, { key: 'series', label: 'Серия' }, { key: 'result', label: 'Результат' }],
  insemination: [{ key: 'bull', label: 'Код или кличка быка', required: true }, { key: 'technician', label: 'Техник' }, { key: 'semen_type', label: 'Тип семени' }],
  calving: [{ key: 'lactation_number', label: 'Номер лактации', type: 'number' }, { key: 'calf_sex', label: 'Пол телёнка' }, { key: 'calf_weight_kg', label: 'Вес телёнка, кг', type: 'number' }, { key: 'calf_inventory_number', label: 'Инвентарный номер телёнка' }, { key: 'note', label: 'Примечание' }],
  milk_test: [{ key: 'milk_kg', label: 'Молоко, кг', type: 'number', required: true }, { key: 'fat_percent', label: 'Жир, %', type: 'number' }, { key: 'protein_percent', label: 'Белок, %', type: 'number' }, { key: 'scc', label: 'Соматические клетки, тыс./мл', type: 'number' }, { key: 'dim', label: 'Дней лактации', type: 'number' }],
  exit: [{ key: 'exit_type', label: 'Вид выбытия (продажа, падеж и др.)', required: true }, { key: 'reason', label: 'Причина' }, { key: 'live_weight_kg', label: 'Живой вес, кг', type: 'number' }, { key: 'act_number', label: 'Номер акта' }],
}

const extraCorrectionFields: Record<string, EventField[]> = {
  insemination: [
    { key: 'detection_method', label: 'Как выявили готовность' },
    { key: 'pregnancy_check_date', label: 'Дата проверки', type: 'date' },
    { key: 'pregnancy_result', label: 'Результат проверки' },
  ],
  calving: [{ key: 'calving_ease', label: 'Ход отёла' }],
  treatment: [{ key: 'veterinarian', label: 'Ветврач' }],
}

export function editableEventFields(type: string) {
  return [...(EVENT_FIELDS[type] ?? []), ...(extraCorrectionFields[type] ?? [])]
}

export function eventFieldStep(key: string) {
  return ['dim', 'duration_days', 'lactation_number'].includes(key) ? '1' : 'any'
}

export function currentEventValues(type: string, data: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(editableEventFields(type).map(({ key }) => [key, String(data[key] ?? '')]))
}

export function changedEventData(type: string, data: Record<string, unknown>, values: Record<string, string>) {
  const changes: Record<string, string | number | null> = {}
  for (const field of editableEventFields(type)) {
    if (!Object.hasOwn(values, field.key)) continue
    const value = (values[field.key] ?? '').trim()
    const previous = data[field.key] ?? null
    if (value === String(previous ?? '').trim()) continue
    const next = value === '' ? null : field.type === 'number' ? Number(value) : value
    if (typeof next === 'number' && !Number.isFinite(next)) throw new Error(`Проверьте число в поле «${field.label}»`)
    if (next !== previous) changes[field.key] = next
  }
  return changes
}
