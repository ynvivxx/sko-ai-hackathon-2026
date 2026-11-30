import { useQuery } from '@tanstack/react-query'
import { Search, TriangleAlert } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import MilkStatusBadge from '../components/MilkStatusBadge'
import RequestFeedback from '../components/RequestFeedback'
import { useAuth } from '../contexts/AuthContext'
import { getMilkRestrictions } from '../lib/api'
import { formatMilkTime, loadMilkPage, milkReferenceAt, MILK_END_UNKNOWN, MILK_LABELS, MILK_STATUSES } from '../lib/milkRestrictions'
import { NOT_SPECIFIED } from '../lib/presentation'

const PAGE_SIZE = 30
const count = new Intl.NumberFormat('ru-RU')

export default function MilkRestrictionsPage() {
  const { user } = useAuth()
  const operator = user?.role === 'operator'
  const [params, setParams] = useSearchParams()
  const asOf = operator ? params.get('as_of') || undefined : undefined
  const requestedStatus = params.get('status')
  const status = MILK_STATUSES.find(value => value === requestedStatus)
  const search = params.get('search') ?? ''
  const rawOffset = Number(params.get('offset'))
  const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0
  const filters = {
    search: search || undefined,
    status,
    import_id: params.get('import_id') || undefined,
    at: milkReferenceAt(asOf),
    include_exited: params.get('include_exited') === 'true',
    limit: PAGE_SIZE,
    offset,
  }
  const query = useQuery({
    queryKey: ['milk-restrictions', 'list', filters],
    queryFn: () => loadMilkPage(getMilkRestrictions, filters),
  })
  const page = query.data
  const linkedImport = operator ? filters.import_id : page?.importId
  const linkedDate = operator ? asOf : page?.at.slice(0, 10)
  const linkContext = { ...(linkedImport ? { import_id: linkedImport } : {}), ...(linkedDate ? { as_of: linkedDate } : {}) }

  function update(key: string, value?: string) {
    const next = new URLSearchParams(params)
    next.delete('offset')
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next)
  }

  return <div className="dashboard">
    <div className="page-heading">
      <h1>Ограничения по молоку</h1>
      {page && <p>По состоянию на {formatMilkTime(page.at)}</p>}
    </div>
    <section className="panel milk-filters" aria-label="Фильтры ограничений">
      <form key={search} className="registry-search" role="search" onSubmit={event => {
        event.preventDefault()
        update('search', String(new FormData(event.currentTarget).get('animal-search') ?? '').trim())
      }}>
        <Search size={18} aria-hidden="true" />
        <input className="input" name="animal-search" aria-label="Поиск по животному" placeholder="Инв. номер, ИНЖ или кличка" defaultValue={search} />
        <button type="submit" className="btn-primary">Найти</button>
        {search && <button type="button" className="btn-secondary" onClick={() => update('search')}>Сбросить</button>}
      </form>
      <label><span className="sr-only">Состояние ограничения</span><select className="select" value={status ?? ''} onChange={event => update('status', event.target.value)}>
        <option value="">Все состояния</option>
        {MILK_STATUSES.map(value => <option key={value} value={value}>{MILK_LABELS[value]}</option>)}
      </select></label>
      <label className="milk-exited-filter"><input type="checkbox" checked={filters.include_exited} onChange={event => update('include_exited', event.target.checked ? 'true' : undefined)} /> Включить выбывших</label>
    </section>
    {!!page?.unassignedTreatments && <div className="milk-warning" role="note"><TriangleAlert size={18} aria-hidden="true" /><div>
      <strong>Лечения без подтверждённой привязки · {count.format(page.unassignedTreatments)}</strong>
      <details className="disclosure"><summary>Подробнее</summary>
        <p>Эти записи относятся к импорту. Без подтверждения их нельзя отнести к конкретному животному.</p>
        <Link className="text-action" to={'/issues?' + new URLSearchParams({ unassigned_treatments: 'true', ...linkContext })}>
          {user?.role === 'zootechnician' ? 'Проверить привязки' : 'Посмотреть записи'}
        </Link>
      </details>
    </div></div>}
    {query.isPending && <p className="panel section-note" role="status">Загрузка ограничений…</p>}
    {query.error && <div className="panel section-note"><RequestFeedback message="Не удалось загрузить ограничения." error={query.error} onRetry={() => void query.refetch()} /></div>}
    {page && <section className="panel" aria-label="Список ограничений">
      <div className="panel-heading"><p className="text-sm text-text-secondary">Животных: {count.format(page.total)}</p></div>
      {page.items.length === 0 && <p className="section-note">{offset ? 'На этой странице записей нет.' : 'По выбранным условиям животных нет.'}</p>}
      {page.items.length > 0 && <div className="passport-table-scroll" tabIndex={0} role="region" aria-label="Таблица ограничений по молоку">
        <table className="tbl milk-list-table">
          <thead><tr><th scope="col">Инв. номер</th><th scope="col">ИНЖ</th><th scope="col">Кличка</th><th scope="col">Состояние ограничения</th><th scope="col">Срок</th></tr></thead>
          <tbody>{page.items.map(animal => {
            const link = new URLSearchParams({ animalId: animal.id, tab: 'health', ...linkContext })
            return <tr key={animal.id}>
              <td className="mono">{animal.inventoryNumber || NOT_SPECIFIED}</td>
              <td className="mono">{animal.inj || NOT_SPECIFIED}</td>
              <td><Link to={'/animals?' + link} className="text-action" aria-label={'Открыть паспорт ' + (animal.name || animal.inventoryNumber || animal.inj || 'животного')}>{animal.name || NOT_SPECIFIED}</Link></td>
              <td><MilkStatusBadge status={animal.status} /></td>
              <td>{animal.until ? formatMilkTime(animal.until) : animal.status === 'no_recorded_restriction' ? NOT_SPECIFIED : MILK_END_UNKNOWN}</td>
            </tr>
          })}</tbody>
        </table>
      </div>}
      {(offset > 0 || page.total > PAGE_SIZE) && <div className="pager">
        <span>{page.items.length ? count.format(offset + 1) + '–' + count.format(offset + page.items.length) + ' из ' + count.format(page.total) : 'Всего ' + count.format(page.total)}</span>
        <div><button className="btn-secondary" type="button" disabled={!offset} onClick={() => update('offset', String(Math.max(0, offset - PAGE_SIZE)))}>Назад</button>
          <button className="btn-secondary" type="button" disabled={offset + PAGE_SIZE >= page.total} onClick={() => update('offset', String(offset + PAGE_SIZE))}>Далее</button></div>
      </div>}
    </section>}
  </div>
}
