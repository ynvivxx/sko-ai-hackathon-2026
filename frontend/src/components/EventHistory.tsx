import type { EventItem } from '../lib/api'
import { dateLabel, EVENT_LABELS, eventFacts } from '../lib/presentation'

export default function EventHistory({ events, onSource }: { events: EventItem[]; onSource?: (id: string) => void }) {
  if (!events.length) return <p className="p-4 text-text-muted">В доступной истории событий нет.</p>
  return <div className="divide-y divide-border">{events.map(event => {
    const facts = eventFacts(event)
    return <article key={event.id} className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex gap-3 items-center"><span className="font-semibold">{EVENT_LABELS[event.type] ?? 'Событие'}</span><time className="mono text-xs text-text-secondary">{dateLabel(event.date)}</time></div>
        {event.source?.kind === 'manual' ? <span className="badge-neutral">Внесено сотрудником</span> : <span className="text-xs text-text-muted">Из Excel{event.resolutionMethod === 'manual' ? ' · связь подтверждена' : ''}</span>}
      </div>
      <dl className="grid grid-cols-1 xl:grid-cols-2 gap-x-6 gap-y-1">{facts.map(([label, value]) => <div key={label} className="flex gap-2 min-w-0"><dt className="text-text-secondary shrink-0">{label}:</dt><dd className="break-words min-w-0">{value}</dd></div>)}</dl>
      {!facts.length && <p className="text-text-muted text-sm">Подробности доступны в исходной записи.</p>}
      {Array.isArray(event.data?.numericIssues) && event.data.numericIssues.length > 0 && <p className="mt-2"><span className="badge-warn">Числовые показатели требуют проверки · {event.data.numericIssues.length}</span></p>}
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-text-muted">
        {event.createdBy && <span>Внёс: {event.createdBy}</span>}
        {event.resolvedBy && <span>Связь подтвердил: {event.resolvedBy}</span>}
        {!event.date && <span className="badge-warn">Дата требует уточнения</span>}
        {onSource && event.source?.sourceRowId && <button className="text-primary underline underline-offset-2" onClick={() => onSource(String(event.source!.sourceRowId))}>Исходная запись</button>}
      </div>
    </article>
  })}</div>
}
