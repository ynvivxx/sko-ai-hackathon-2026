import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import DataNotice from './DataNotice'
import { problemGuidance } from '../lib/dataGuidance'
import { useQuery } from '@tanstack/react-query'
import { FileSpreadsheet, History, TriangleAlert } from 'lucide-react'
import { getAnimalEvents, type EventItem } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import { canChangeEvent } from '../lib/roles'
import ManualEventDialog, { type ManualEventAction } from './ManualEventDialog'
import { eventPageMatches, type PassportEventTab } from '../lib/passportSections'
import { dateLabel, EVENT_LABELS, eventFacts, eventNumericIssues, MILK_COLUMNS, milkValues, NOT_SPECIFIED, type AnimalChoice } from '../lib/presentation'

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

  return <div className="event-table-source">
    <span className="event-source-label">{manual ? 'Внесено сотрудником' : imported ? 'Из Excel' : NOT_SPECIFIED}</span>
    {event.recordStatus === 'cancelled' && <div>
      <span className="badge-warn">Отменено</span>
      {event.cancellationNote && <p className="event-source-note">{event.cancellationNote}</p>}
    </div>}
    {event.createdBy && <span className="event-source-note">Внёс: {event.createdBy}</span>}
    {source?.sourceRowId != null && <button className="text-action event-open-source" type="button" onClick={() => onSource(String(source.sourceRowId))}><FileSpreadsheet size={15} aria-hidden="true" />Исходная запись</button>}
    {confirmed && <div className="event-source-note">
      <span>Связь подтверждена вручную</span>
      {(confirmedBy || confirmedAt) && <span>{[confirmedBy, confirmedAt && dateLabel(confirmedAt)].filter(Boolean).join(' · ')}</span>}
      {confirmation?.resolutionNote && <span>{confirmation.resolutionNote}</span>}
    </div>}
    {issues.length > 0 && <details className="event-check">
      <summary><TriangleAlert size={14} aria-hidden="true" />Проверить показатели ({issues.length})</summary>
      <DataNotice guidance={problemGuidance('INVALID_NUMBER')} /><ul>{issues.map((issue, index) => <li key={index}>{issue.field}: {String(issue.rawValue ?? NOT_SPECIFIED)}{issue.message && ' · ' + issue.message}</li>)}</ul>
    </details>}
    {recordWarnings.length > 0 && <details className="event-check">
      <summary><TriangleAlert size={14} aria-hidden="true" />Предупреждения о записи</summary>
      {recordWarnings.map(warning => <DataNotice key={warning.code} guidance={{title:warning.message,meaning:'Этот факт сохранён с предупреждением: порядок или полноту истории нельзя подтвердить автоматически.',next:manual ? 'Сверьте даты и историю животного. Ошибочное ручное событие можно исправить или отменить через действия записи; при отсутствии прав обратитесь к ответственному специалисту.' : 'Откройте исходную запись и сверьте её с историей животного. Исправление первоисточника выполняется с повторным импортом.',owner:['treatment','vet_activity'].includes(event.type) ? 'Ветврач' : event.type === 'milk_test' ? 'Оператор или зоотехник' : 'Зоотехник',level:'review'}} />)}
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
        <th scope="col">Источник и проверка</th>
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

export default function PassportEventSection({ animal, importId, asOf, tab, offset, onOffset, onSource }: {
  animal: AnimalChoice
  importId?: string
  asOf?: string
  tab: PassportEventTab
  offset: number
  onOffset: (offset: number) => void
  onSource: (id: string) => void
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
        {page && <p>{fullHistory ? 'Вся история, включая поздние и недатированные записи.' : 'Только датированные события не позже выбранной даты; недатированные доступны во всей истории.'} Отменённые записи обозначены отдельно.</p>}
      </div>
    </div>
    {query.isLoading && <p className="section-note" role="status">Загрузка событий…</p>}
    {query.error && <div className="section-note"><p role="alert" className="text-err-text">Не удалось загрузить события. {query.error.message}</p><button className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
    {invalidPage && <div className="section-note"><p role="alert" className="text-err-text">Сервер вернул события вне выбранного раздела.</p><button className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
    {notice && <p className="manual-event-notice" role="status">{notice}</p>}
    {page && page.items.length > 0 && <EventsTable items={page.items} label={tab.label} milk={tab.key === 'milk'} onSource={onSource}
      role={user?.role} onAction={next => { setNotice(''); setAction(next) }} />}
    {page && page.items.length === 0 && <p className="section-note">{offset > 0 ? 'На этой странице записей нет.' : 'В этом разделе записей нет.'}</p>}
    {page && (offset > 0 || total > EVENTS_PER_PAGE) && <div className="pager">
      <span>{page.items.length ? number.format(offset + 1) + '–' + number.format(offset + page.items.length) + ' из ' + number.format(total) : 'Всего записей: ' + number.format(total)}</span>
      <div><button className="btn-secondary" disabled={!offset} onClick={() => onOffset(Math.max(0, offset - EVENTS_PER_PAGE))}>Назад</button>
        <button className="btn-secondary" disabled={offset + EVENTS_PER_PAGE >= total} onClick={() => onOffset(offset + EVENTS_PER_PAGE)}>Далее</button></div>
    </div>}
    {action && <ManualEventDialog key={action.kind + ':' + action.event.id} action={action} animal={animal} role={user?.role}
      onClose={() => setAction(null)} onSaved={message => { setAction(null); setNotice(message) }} />}
  </section>
}
