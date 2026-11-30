import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import RequestFeedback from './RequestFeedback'
import { useQuery } from '@tanstack/react-query'
import { FileSpreadsheet, History, TriangleAlert } from 'lucide-react'
import { getAnimalEvents, type EventItem } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import { canChangeEvent } from '../lib/roles'
import ManualEventDialog, { type ManualEventAction } from './ManualEventDialog'
import { eventPageMatches, type PassportEventTab } from '../lib/passportSections'
import { operatorRefreshOptions } from '../lib/operatorAnalytics'
import { dateLabel, EVENT_LABELS, eventFacts, eventFieldLabel, eventNumericIssues, MILK_COLUMNS, milkValues, NOT_SPECIFIED, type AnimalChoice } from '../lib/presentation'

const EVENTS_PER_PAGE = 30
const number = new Intl.NumberFormat('ru-RU')

function EventProvenance({ event, onSource, role, onAction }: {
  event: EventItem
  onSource: (id: string) => void
  role?: string
  onAction: (action: ManualEventAction) => void
}) {
  const source = event.source
  const manual = source?.kind === 'manual'
  const imported = source?.kind === 'excel' || source?.kind === 'import' || !!source?.sourceRowId
  const confirmation = event.resolutionOrigin
  const confirmedBy = confirmation?.resolvedBy || event.resolvedBy
  const confirmedAt = confirmation?.resolvedAt || event.resolvedAt
  const confirmed = !!(confirmation || confirmedBy || confirmedAt || (!manual && event.resolutionMethod === 'manual'))
  const issues = eventNumericIssues(event)
  const recordWarnings = Array.isArray(event.data?.recordWarnings) ? event.data.recordWarnings as Array<{ code: string; message: string }> : []
  const needsReview = issues.length > 0 || recordWarnings.length > 0

  return <div className="event-table-source">
    <span className="event-source-label">{manual ? 'Внесено сотрудником' : imported ? 'Из Excel' : NOT_SPECIFIED}</span>
    {event.recordStatus === 'cancelled' && <span className="badge-warn">Отменено</span>}
    {(source?.sourceRowId != null || confirmed || event.createdBy || event.cancellationNote || needsReview) && <details className="disclosure event-source-note">
      <summary>{needsReview ? <><TriangleAlert size={14} aria-hidden="true" /> Сведения требуют проверки</> : 'Источник и основание'}</summary>
      {source?.sourceRowId != null && <button className="text-action event-open-source" type="button" onClick={() => onSource(String(source.sourceRowId))}><FileSpreadsheet size={15} aria-hidden="true" />Исходная запись</button>}
      {event.createdBy && <p>Внёс: {event.createdBy}</p>}
      {event.cancellationNote && <p>Основание отмены: {event.cancellationNote}</p>}
      {confirmed && <p>Связь подтверждена вручную{[confirmedBy, confirmedAt && dateLabel(confirmedAt), confirmation?.resolutionNote].filter(Boolean).map(part => ' · ' + part).join('')}</p>}
      {issues.length > 0 && <ul>{issues.map((issue, index) => <li key={index}>{eventFieldLabel(event.type, issue.field)} · {String(issue.rawValue ?? NOT_SPECIFIED)}{issue.message && ' · ' + issue.message}</li>)}</ul>}
      {recordWarnings.map(warning => <p key={warning.code}>{warning.message}</p>)}
    </details>}
    {manual && <div className="manual-event-actions">
      {canChangeEvent(role, event) && <>
        <button type="button" className="text-action" onClick={() => onAction({ kind: 'correct', event })}>Исправить</button>
        <button type="button" className="text-action" onClick={() => onAction({ kind: 'cancel', event })}>Отменить запись</button>
      </>}
      <button type="button" className="text-action" onClick={() => onAction({ kind: 'history', event })}>История изменений</button>
    </div>}
  </div>
}

export function EventsTable({ items, milk, label, onSource, role, onAction }: {
  items: EventItem[]
  milk: boolean
  label: string
  onSource: (id: string) => void
  role?: string
  onAction: (action: ManualEventAction) => void
}) {
  return <div className="passport-table-scroll" role="region" aria-label={'Таблица · ' + label} tabIndex={0}>
    <table className={'tbl passport-event-table' + (milk ? ' milk-event-table' : '')}>
      <thead><tr>
        <th scope="col">Дата</th>
        {milk ? MILK_COLUMNS.map(({ label, unit }) => <th scope="col" className="event-number" key={label}>{label} <span>{unit}</span></th>) : <>
          <th scope="col">Событие</th><th scope="col">Сведения</th>
        </>}
        <th scope="col">Запись</th>
      </tr></thead>
      <tbody>{items.map(event => <tr key={event.id} className={event.recordStatus === 'cancelled' ? 'cancelled-event-row' : undefined}>
        <td className="event-table-date">{event.date ? <time dateTime={event.date}>{dateLabel(event.date)}</time> : <span className="text-text-muted">{NOT_SPECIFIED}</span>}</td>
        {milk ? milkValues(event).map(({ text, issue, missing }, index) => <td className="event-number" key={index}>
          <span className={issue ? 'text-warn-text' : missing ? 'text-text-muted' : 'mono'}>{text}</span>
        </td>) : <>
          <td className="event-table-type">{EVENT_LABELS[event.type] ?? 'Событие'}</td>
          <td><dl className="event-table-facts">
            {eventFacts(event, true).map(([field, value]) => <div key={field}><dt>{field}</dt><dd className={value === NOT_SPECIFIED ? 'text-text-muted' : undefined}>{value}</dd></div>)}
            {!EVENT_LABELS[event.type] && <div><dt>Подробности</dt><dd className="text-text-muted">{NOT_SPECIFIED}</dd></div>}
          </dl></td>
        </>}
        <td><EventProvenance event={event} onSource={onSource} role={role} onAction={onAction} /></td>
      </tr>)}</tbody>
    </table>
  </div>
}

export default function PassportEventSection({ animal, importId, asOf, tab, offset, onOffset, onSource, onDraftChange }: {
  animal: AnimalChoice
  importId?: string
  asOf?: string
  tab: PassportEventTab
  offset: number
  onOffset: (offset: number) => void
  onSource: (id: string) => void
  onDraftChange?: (open: boolean) => void
}) {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const fullHistory = params.get('history') === 'all'
  const cutoff = fullHistory ? undefined : asOf
  const [action, setAction] = useState<ManualEventAction | null>(null)
  const [notice, setNotice] = useState('')
  const animalId = animal.id
  const filter = tab.types.length === 2 ? { event_types: tab.types } : { event_type: tab.types[0] }
  const query = useQuery({
    ...(user?.role === 'operator' ? operatorRefreshOptions : {}),
    queryKey: ['animal-events', animalId, tab.key, offset, importId, 'include-cancelled', cutoff],
    queryFn: () => getAnimalEvents(animalId, { ...filter, import_id: importId, as_of: cutoff, newest_first: true, include_cancelled: true, limit: EVENTS_PER_PAGE, offset }),
  })
  const invalidPage = query.data && !eventPageMatches(query.data, tab.types)
  const page = invalidPage ? undefined : query.data
  const total = page?.total ?? 0

  return <section className="panel">
    <div className="panel-heading history-heading">
      <div><h2><History size={20} aria-hidden="true" />{tab.label}{page && <span className="history-count" aria-label={'Количество записей: ' + number.format(total)}>{number.format(total)}</span>}</h2>
        <label className="label">Период событий <select className="select" value={fullHistory ? 'all' : 'as_of'} onChange={event => {
          const mode = event.target.value
          setParams(previous => {
            const next = new URLSearchParams(previous)
            next.set('history', mode)
            next.delete('event_offset')
            return next
          })
        }}><option value="as_of">На дату среза{asOf ? ' · ' + dateLabel(asOf) : ''}</option><option value="all">Вся история</option></select></label>
      </div>
    </div>
    {query.isLoading && <p className="section-note" role="status">Загрузка событий…</p>}
    {query.error && <div className="section-note"><RequestFeedback message={page ? 'Не удалось обновить события. Показаны последние полученные данные.' : 'Не удалось загрузить события.'} error={query.error} onRetry={() => void query.refetch()} /></div>}
    {invalidPage && <div className="section-note"><p role="alert" className="text-err-text">Сервер вернул события вне выбранного раздела.</p><button className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
    {notice && <p className="manual-event-notice" role="status">{notice}</p>}
    {page && page.items.length > 0 && <EventsTable items={page.items} label={tab.label} milk={tab.key === 'milk'} onSource={onSource}
      role={user?.role} onAction={next => { setNotice(''); setAction(next); onDraftChange?.(next.kind !== 'history') }} />}
    {page && page.items.length === 0 && <p className="section-note">{offset > 0 ? 'На этой странице записей нет.' : 'В этом разделе записей нет.'}</p>}
    {page && (offset > 0 || total > EVENTS_PER_PAGE) && <div className="pager">
      <span>{page.items.length ? number.format(offset + 1) + '–' + number.format(offset + page.items.length) + ' из ' + number.format(total) : 'Всего записей: ' + number.format(total)}</span>
      <div><button className="btn-secondary" disabled={!offset} onClick={() => onOffset(Math.max(0, offset - EVENTS_PER_PAGE))}>Назад</button>
        <button className="btn-secondary" disabled={offset + EVENTS_PER_PAGE >= total} onClick={() => onOffset(offset + EVENTS_PER_PAGE)}>Далее</button></div>
    </div>}
    {action && <ManualEventDialog key={action.kind + ':' + action.event.id} action={action} animal={animal} role={user?.role}
      onClose={() => { setAction(null); onDraftChange?.(false) }}
      onSaved={message => { setAction(null); setNotice(message); onDraftChange?.(false) }} />}
  </section>
}
