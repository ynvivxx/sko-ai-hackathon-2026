import { Activity, Baby, Droplets, FileSpreadsheet, HeartPulse, ShieldCheck, Truck, Waypoints } from 'lucide-react'
import type { EventItem } from '../lib/api'
import { dateLabel, EVENT_LABELS, eventFacts } from '../lib/presentation'

const eventIcons: Record<string, typeof Activity> = {
  movement: Waypoints,
  insemination: Activity,
  calving: Baby,
  milk_test: Droplets,
  treatment: HeartPulse,
  vet_activity: ShieldCheck,
  exit: Truck,
}

export default function EventHistory({ events, onSource }: { events: EventItem[]; onSource?: (id: string) => void }) {
  if (!events.length) return <p className="section-note">В доступной истории событий нет.</p>
  return <ol className="event-timeline">{events.map(event => {
    const facts = eventFacts(event)
    const Icon = eventIcons[event.type] ?? Activity
    const sourceId = event.source?.sourceRowId
    const manual = event.source?.kind === 'manual'

    return <li key={event.id}><article className="timeline-entry">
      <span className={'event-mark event-' + event.type}><Icon size={17} aria-hidden="true" /></span>
      <div className="timeline-body">
        <div className="timeline-title"><h3>{EVENT_LABELS[event.type] ?? 'Событие'}</h3>
          {event.date ? <time dateTime={event.date}>{dateLabel(event.date)}</time> : <span className="badge-warn">Дата уточняется</span>}
        </div>
        {facts.length > 0 && <dl className="timeline-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
        {Array.isArray(event.data?.numericIssues) && event.data.numericIssues.length > 0 && <p className="mt-2"><span className="badge-warn">Числовые показатели требуют проверки · {event.data.numericIssues.length}</span></p>}
        <div className="timeline-meta">
          <span>{manual ? 'Внесено сотрудником' : 'Из Excel'}{event.resolutionMethod === 'manual' && !manual ? ' · связь подтверждена' : ''}</span>
          {event.createdBy && <span>Внёс: {event.createdBy}</span>}
          {event.resolvedBy && <span>Связь подтвердил: {event.resolvedBy}</span>}
          {onSource && sourceId && <button className="text-action" type="button" onClick={() => onSource(String(sourceId))}><FileSpreadsheet size={15} aria-hidden="true" /> Исходная запись</button>}
        </div>
      </div>
    </article></li>
  })}</ol>
}
