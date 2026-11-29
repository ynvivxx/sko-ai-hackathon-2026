import { Activity, Baby, Droplets, FileSpreadsheet, HeartPulse, ShieldCheck, Truck, Waypoints } from 'lucide-react'
import type { EventItem } from '../lib/api'
import { dateLabel, EVENT_LABELS, eventFacts, eventFieldLabel, eventNumericIssues, NOT_SPECIFIED } from '../lib/presentation'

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
    const numericIssues = eventNumericIssues(event)

    return <li key={event.id}><article className="timeline-entry">
      <span className={'event-mark event-' + event.type}><Icon size={17} aria-hidden="true" /></span>
      <div className="timeline-body">
        <div className="timeline-title"><h3>{EVENT_LABELS[event.type] ?? 'Событие'}</h3>
          {event.date ? <time dateTime={event.date}>{dateLabel(event.date)}</time> : <span className="badge-warn">Дата уточняется</span>}
        </div>
        {facts.length > 0 && <dl className="timeline-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
        <div className="timeline-meta">
          <span>{manual ? 'Внесено сотрудником' : 'Из Excel'}</span>
        </div>
        {(sourceId || event.createdBy || event.resolvedBy || numericIssues.length > 0) && <details className="disclosure event-source-note">
          <summary>Источник и основание</summary>
          {event.createdBy && <p>Внёс: {event.createdBy}</p>}
          {event.resolvedBy && <p>Связь подтвердил: {event.resolvedBy}</p>}
          {event.resolutionOrigin?.resolutionNote && <p>Основание: {event.resolutionOrigin.resolutionNote}</p>}
          {numericIssues.map((issue, index) => <p key={index}>{eventFieldLabel(event.type, issue.field)} · {String(issue.rawValue ?? NOT_SPECIFIED)}</p>)}
          {onSource && sourceId && <button className="text-action" type="button" onClick={() => onSource(String(sourceId))}><FileSpreadsheet size={15} aria-hidden="true" /> Исходная запись</button>}
        </details>}
      </div>
    </article></li>
  })}</ol>
}
