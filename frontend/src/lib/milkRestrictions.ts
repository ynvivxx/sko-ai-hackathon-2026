import type { MilkFacts, MilkRestrictionList, MilkRestrictionListParams, MilkRestrictionStatus, MilkTreatment } from './api'

export const MILK_STATUSES = ['restricted', 'needs_review', 'no_recorded_restriction'] as const

export const MILK_LABELS: Record<MilkRestrictionStatus, string> = {
  restricted: 'Есть ограничение по молоку',
  needs_review: 'Требуется уточнение ветврача',
  no_recorded_restriction: 'Ограничение не зафиксировано',
}

export const MILK_REASONS: Record<string, string> = {
  TREATMENT_DATE_UNKNOWN: 'В первоисточнике отсутствует дата лечения',
  LEGACY_TREATMENT_REQUIRES_REVIEW: 'Лечение из журнала ждёт подтверждения ветврача',
  WITHDRAWAL_NOT_CONFIRMED: 'Сведения об ограничении не подтверждены',
  TREATMENT_ONGOING: 'Лечение продолжается',
  COMPLETION_NOT_CONFIRMED: 'Завершение лечения не подтверждено',
  WAITING_PERIOD_UNKNOWN: 'Период ожидания не указан',
  LAST_ADMINISTRATION_UNKNOWN: 'Фактическое последнее введение не зафиксировано',
  INVALID_WAITING_PERIOD: 'Записанный период ожидания требует проверки',
  WITHDRAWAL_PERIOD_ACTIVE: 'Подтверждённый период ожидания ещё действует',
  RECORDED_PERIOD_ENDED: 'Записанный период ожидания завершился',
}

const farmTime = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  timeZone: 'Etc/GMT-5',
})

export function formatMilkTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : farmTime.format(date) + ' (UTC+5)'
}

export const MILK_END_UNKNOWN = 'Срок окончания не определён'

// A historical calendar cutoff includes the whole farm day, like herd state.
// Today's cutoff uses the actual server time, not an advance release tonight.
export function milkReferenceAt(asOf?: string, now = new Date()) {
  if (!asOf) return undefined
  const today = new Date(now.getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10)
  return asOf === today ? undefined : asOf + 'T23:59:59.999999+05:00'
}

export const MILK_FACT_LABELS = {
  treatment_completed: 'Лечение завершено',
  last_administration_at: 'Последнее введение',
  milk_withhold_days: 'Ожидание по молоку, дней',
  milk_restriction_until: 'Подтверждённое окончание ограничения',
  withdrawal_note: 'Основание сведений об ограничении',
} satisfies Record<keyof MilkFacts, string>

export function treatmentMilkFacts(treatment: MilkTreatment): MilkFacts {
  return {
    treatment_completed: treatment.treatmentCompleted,
    last_administration_at: treatment.lastAdministrationAt,
    milk_withhold_days: treatment.waitingDays,
    milk_restriction_until: treatment.calculationMethod === 'veterinarian_recorded_end' ? treatment.until : null,
    withdrawal_note: treatment.basis,
  }
}

export function milkTimeParts(value?: string | null) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value ?? '')
  return { date: m?.[1] ?? '', time: m?.[2] ?? '', offset: m?.[3] === 'Z' ? '+00:00' : m?.[3] ?? '+05:00' }
}

export function milkDateInput(value: string): string {
  const trimmed = value.trim()
  const raw = /^\d{8}$/.test(trimmed) ? trimmed.slice(0,2) + '.' + trimmed.slice(2,4) + '.' + trimmed.slice(4) : trimmed
  const local = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(raw)
  const iso = local ? `${local[3]}-${local[2]}-${local[1]}` : raw
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error('Укажите дату целиком: ДД.ММ.ГГГГ.')
  const instant = new Date(iso + 'T00:00:00Z')
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0,10) !== iso) throw new Error('Такой календарной даты не существует.')
  return iso
}

export function milkDateDisplay(iso: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso.slice(8,10) + '.' + iso.slice(5,7) + '.' + iso.slice(0,4) : iso
}

export function formatDateTyping(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return milkDateDisplay(value)
  const digits = value.replace(/\D/g, '').slice(0,8)
  return [digits.slice(0,2), digits.slice(2,4), digits.slice(4,8)].filter(Boolean).join('.')
}

export function readMilkFacts(form: FormData, requireConfirmation: boolean): MilkFacts {
  const field = (name: string) => String(form.get(name) ?? '').trim()
  const timestamp = (prefix: string, label: string) => {
    const date = field(prefix + '_date')
    const time = field(prefix + '_time')
    if (!date && !time) return null
    const offset = field(prefix + '_offset')
    if (!date || !time || !/^[+-](?:[01]\d|2[0-3]):[0-5]\d$/.test(offset)) {
      throw new Error(label + '. Укажите дату, время и часовой пояс, например +05:00.')
    }
    return milkDateInput(date) + 'T' + (time.length === 5 ? time + ':00' : time) + offset
  }
  const completed = field('treatment_completed')
  const note = field('withdrawal_note')
  if (requireConfirmation && !completed) throw new Error('Укажите, завершено ли лечение.')
  if (requireConfirmation && !note) throw new Error('Укажите основание уточнения.')
  const period = field('milk_withhold_days')
  const days = period ? Number(period) : null
  if (days !== null && !Number.isFinite(days)) throw new Error('Укажите числовой период ожидания.')
  return {
    treatment_completed: completed === '' ? null : completed === 'yes',
    last_administration_at: timestamp('last_administration_at', 'Последнее введение'),
    milk_withhold_days: days,
    milk_restriction_until: timestamp('milk_restriction_until', 'Окончание ограничения'),
    withdrawal_note: note || null,
  }
}

export function changedMilkFacts(original: Record<string, unknown>, facts: MilkFacts): Partial<MilkFacts> {
  return Object.fromEntries(Object.entries(facts).filter(([key, next]) => {
    const previous = original[key] ?? null
    if ((key === 'last_administration_at' || key === 'milk_restriction_until') && typeof previous === 'string') {
      const parts = milkTimeParts(previous)
      if (parts.date && parts.time) {
        const time = parts.time.length === 5 ? parts.time + ':00' : parts.time
        return next !== parts.date + 'T' + time + parts.offset
      }
    }
    return next !== previous
  }))
}

export function mergeMilkFacts(base: MilkFacts, local: MilkFacts, remote: MilkFacts) {
  const comparable = (key: keyof MilkFacts, value: unknown) => {
    if (value == null || value === '') return null
    if ((key === 'last_administration_at' || key === 'milk_restriction_until') && typeof value === 'string') {
      const instant = Date.parse(value)
      if (Number.isFinite(instant)) return instant
    }
    return value
  }
  const facts = { ...remote }
  const conflicts: (keyof MilkFacts)[] = []
  for (const key of Object.keys(MILK_FACT_LABELS) as (keyof MilkFacts)[]) {
    const original = comparable(key, base[key])
    const mine = comparable(key, local[key])
    const latest = comparable(key, remote[key])
    if (mine === original) continue
    if (latest !== original && mine !== latest) conflicts.push(key)
    // Keep the validated local draft; conflicting values require an explicit choice.
    Object.assign(facts, { [key]: local[key] })
  }
  return { facts, conflicts }
}

type ReadMilkPage = (params: MilkRestrictionListParams) => Promise<MilkRestrictionList>

export async function loadMilkPage(read: ReadMilkPage, params: MilkRestrictionListParams & { limit: number; offset: number }) {
  if (params.status) return read(params)
  for (let attempt = 0; attempt < 2; attempt++) {
    const summary = await read({ ...params, offset: 0, limit: 1 })
    let skip = params.offset
    let remaining = params.limit
    const windows = MILK_STATUSES.flatMap(status => {
      const count = summary.counts[status]
      if (skip >= count) { skip -= count; return [] }
      const limit = Math.min(remaining, count - skip)
      const request = { ...params, at: summary.at, import_id: summary.importId ?? params.import_id, status, offset: skip, limit }
      skip = 0
      remaining -= limit
      return limit ? [request] : []
    })
    const pages = await Promise.all(windows.map(read))
    const items = pages.flatMap(page => page.items)
    const expected = Math.max(0, Math.min(params.limit, summary.total - params.offset))
    const consistent = pages.every((page, index) => {
      const window = windows[index]
      return page.importId === summary.importId
        && page.total === summary.counts[window.status]
        && page.items.length === window.limit
        && page.items.every(item => item.status === window.status)
    })
    if (consistent && items.length === expected && new Set(items.map(item => item.id)).size === items.length) {
      return { ...summary, items }
    }
  }
  throw new Error('Данные изменились во время загрузки. Повторите запрос.')
}
