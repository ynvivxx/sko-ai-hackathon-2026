import { useQueries, useQuery } from '@tanstack/react-query'
import { getAnimal, getEventHistory, type EventRevision } from '../lib/api'
import { editableEventFields } from '../lib/eventFields'
import { formatMilkTime, MILK_FACT_LABELS } from '../lib/milkRestrictions'
import { animalChoiceLabel, dateLabel, NOT_SPECIFIED, type AnimalChoice } from '../lib/presentation'

const revisionTime = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Qyzylorda' })

function revisionChanges(revision: EventRevision, animalName: (id?: string) => string): Array<[string, string, string]> {
  const { before, after } = revision
  const result: Array<[string, string, string]> = []
  if (before.animalId !== after.animalId) result.push(['Животное', animalName(before.animalId), animalName(after.animalId)])
  if (before.date !== after.date) result.push(['Дата события', before.date ? dateLabel(before.date) : NOT_SPECIFIED, after.date ? dateLabel(after.date) : NOT_SPECIFIED])
  if (before.recordStatus !== after.recordStatus && after.recordStatus === 'cancelled') result.push(['Статус записи', 'Действует', 'Отменено'])
  for (const field of editableEventFields(after.type)) {
    const previous = before.data?.[field.key]
    const next = after.data?.[field.key]
    if ((previous ?? '') === (next ?? '')) continue
    const format = (value: unknown) => {
      if (typeof value !== 'string' && typeof value !== 'number' || value === '') return NOT_SPECIFIED
      return field.type === 'date' ? dateLabel(String(value)) : String(value)
    }
    result.push([field.label, format(previous), format(next)])
  }
  if (after.type === 'treatment') {
    for (const [key, label] of Object.entries(MILK_FACT_LABELS)) {
      if (key === 'milk_withhold_days') continue
      const previous = before.data?.[key]
      const next = after.data?.[key]
      if ((previous ?? '') === (next ?? '')) continue
      const display = (value: unknown) => {
        if (typeof value === 'boolean') return value ? 'Завершено' : 'Продолжается'
        if (typeof value !== 'string' || value === '') return NOT_SPECIFIED
        return key === 'last_administration_at' || key === 'milk_restriction_until' ? formatMilkTime(value) : value
      }
      result.push([label, display(previous), display(next)])
    }
  }
  return result
}

export default function ManualEventHistory({ id, animal }: { id: string | number; animal: AnimalChoice }) {
  const query = useQuery({ queryKey: ['event-revisions', String(id)], queryFn: () => getEventHistory(id), staleTime: 0 })
  const revisions = query.data?.revisions ?? []
  const ids = [...new Set(revisions.flatMap(revision => revision.before.animalId !== revision.after.animalId
    ? [revision.before.animalId, revision.after.animalId] : []))]
    .filter((id): id is string => !!id && id !== animal.id)
  const animals = useQueries({ queries: ids.map(id => ({ queryKey: ['animal', id], queryFn: () => getAnimal(id) })) })

  const animalName = (id?: string) => {
    if (!id) return NOT_SPECIFIED
    if (id === animal.id) return animalChoiceLabel(animal)
    const result = animals[ids.indexOf(id)]
    if (result?.isPending) return 'Загрузка карточки…'
    const identified = result?.data
    return animalChoiceLabel(identified && { id: identified.id, ...identified.identity })
  }

  if (query.isLoading) return <p role="status">Загрузка истории изменений…</p>
  if (query.error) return <div className="space-y-2"><p role="alert" className="text-err-text">Не удалось загрузить историю. {query.error.message}</p>
    <button type="button" className="btn-secondary" onClick={() => void query.refetch()}>Повторить</button></div>
  if (!query.data) return null

  return <div className="space-y-3">
    {query.data.event.recordStatus === 'cancelled' && <p className="badge-warn">Отменено</p>}
    {!revisions.length && <p className="text-text-muted">У этой записи ещё нет изменений.</p>}
    {revisions.length > 0 && <ol className="space-y-3">
      {revisions.toReversed().map(revision => {
        const changes = revisionChanges(revision, animalName)
        const time = new Date(revision.changedAt)
        return <li key={revision.version} className="manual-history-item">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3>{revision.action === 'cancel_event' ? 'Отмена записи' : 'Исправление записи'}</h3>
            <time dateTime={revision.changedAt}>{Number.isNaN(time.getTime()) ? NOT_SPECIFIED : revisionTime.format(time)}</time>
          </div>
          <p><strong>Автор</strong> {revision.changedBy || NOT_SPECIFIED}</p>
          <p><strong>Основание</strong> {revision.note || NOT_SPECIFIED}</p>
          {changes.length > 0 && <table className="tbl manual-history-changes">
            <thead><tr><th scope="col">Поле</th><th scope="col">Было</th><th scope="col">Стало</th></tr></thead>
            <tbody>{changes.map(([label, before, after]) => <tr key={label}>
              <th scope="row">{label}</th><td>{before}</td><td>{after}</td>
            </tr>)}</tbody>
          </table>}
        </li>
      })}
    </ol>}
  </div>
}
