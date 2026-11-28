import { useQuery } from '@tanstack/react-query'
import { FileSpreadsheet, History, TriangleAlert } from 'lucide-react'
import { getAnimalEvents, type EventItem } from '../lib/api'
import { eventPageMatches, type PassportEventTab } from '../lib/passportSections'
import { dateLabel, EVENT_LABELS, eventFacts, eventNumericIssues, MILK_COLUMNS, milkValues, NOT_SPECIFIED } from '../lib/presentation'

const EVENTS_PER_PAGE = 30
const number = new Intl.NumberFormat('ru-RU')

function EventProvenance({ event, onSource }: { event: EventItem; onSource: (id: string) => void }) {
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
    {event.createdBy && <span className="event-source-note">Внёс: {event.createdBy}</span>}
    {source?.sourceRowId != null && <button className="text-action event-open-source" type="button" onClick={() => onSource(String(source.sourceRowId))}><FileSpreadsheet size={15} aria-hidden="true" />Исходная запись</button>}
    {confirmed && <div className="event-source-note">
      <span>Связь подтверждена вручную</span>
      {(confirmedBy || confirmedAt) && <span>{[confirmedBy, confirmedAt && dateLabel(confirmedAt)].filter(Boolean).join(' · ')}</span>}
      {confirmation?.resolutionNote && <span>{confirmation.resolutionNote}</span>}
    </div>}
    {issues.length > 0 && <details className="event-check">
      <summary><TriangleAlert size={14} aria-hidden="true" />Проверить показатели ({issues.length})</summary>
      <ul>{issues.map((issue, index) => <li key={index}>{issue.field}: {String(issue.rawValue ?? NOT_SPECIFIED)}{issue.message && ' · ' + issue.message}</li>)}</ul>
    </details>}
    {recordWarnings.length > 0 && <details className="event-check">
      <summary><TriangleAlert size={14} aria-hidden="true" />Предупреждения о записи</summary>
      <ul>{recordWarnings.map(warning => <li key={warning.code}>{warning.message}</li>)}</ul>
    </details>}
  </div>
}

function EventsTable({ items, milk, label, onSource }: { items: EventItem[]; milk: boolean; label: string; onSource: (id: string) => void }) {
  return <div className="passport-table-scroll" role="region" aria-label={'Таблица · ' + label} tabIndex={0}>
    <table className={'tbl passport-event-table' + (milk ? ' milk-event-table' : '')}>
      <thead><tr>
        <th scope="col">Дата</th>
        {milk ? MILK_COLUMNS.map(({ label, unit }) => <th scope="col" className="event-number" key={label}>{label} <span>{unit}</span></th>) : <>
          <th scope="col">Событие</th><th scope="col">Сведения</th>
        </>}
        <th scope="col">Источник и проверка</th>
      </tr></thead>
      <tbody>{items.map(event => <tr key={event.id}>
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
        <td><EventProvenance event={event} onSource={onSource} /></td>
      </tr>)}</tbody>
    </table>
  </div>
}

export default function PassportEventSection({ animalId, importId, tab, offset, onOffset, onSource }: {
  animalId: string
  importId?: string
  tab: PassportEventTab
  offset: number
  onOffset: (offset: number) => void
  onSource: (id: string) => void
}) {
  const filter = tab.types.length === 2 ? { event_types: tab.types } : { event_type: tab.types[0] }
  const query = useQuery({
    queryKey: ['animal-events', animalId, tab.key, offset, importId],
    queryFn: () => getAnimalEvents(animalId, { ...filter, import_id: importId, newest_first: true, limit: EVENTS_PER_PAGE, offset }),
  })
  const invalidPage = query.data && !eventPageMatches(query.data, tab.types)
  const page = invalidPage ? undefined : query.data
  const total = page?.total ?? 0

  return <section className="panel">
    <div className="panel-heading history-heading">
      <div><h2><History size={20} aria-hidden="true" />{tab.label}{page && <span className="history-count" aria-label={'Количество записей: ' + number.format(total)}>{number.format(total)}</span>}</h2>
        {page && <p>От новых записей к ранним</p>}
      </div>
    </div>
    {query.isLoading && <p className="section-note" role="status">Загрузка событий…</p>}
    {query.error && <div className="section-note"><p role="alert" className="text-err-text">Не удалось загрузить события. {query.error.message}</p><button className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
    {invalidPage && <div className="section-note"><p role="alert" className="text-err-text">Сервер вернул события вне выбранного раздела.</p><button className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
    {page && page.items.length > 0 && <EventsTable items={page.items} label={tab.label} milk={tab.key === 'milk'} onSource={onSource} />}
    {page && page.items.length === 0 && <p className="section-note">{offset > 0 ? 'На этой странице записей нет.' : 'В этом разделе записей нет.'}</p>}
    {page && (offset > 0 || total > EVENTS_PER_PAGE) && <div className="pager">
      <span>{page.items.length ? number.format(offset + 1) + '–' + number.format(offset + page.items.length) + ' из ' + number.format(total) : 'Всего записей: ' + number.format(total)}</span>
      <div><button className="btn-secondary" disabled={!offset} onClick={() => onOffset(Math.max(0, offset - EVENTS_PER_PAGE))}>Назад</button>
        <button className="btn-secondary" disabled={offset + EVENTS_PER_PAGE >= total} onClick={() => onOffset(offset + EVENTS_PER_PAGE)}>Далее</button></div>
    </div>}
  </section>
}
