import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import MilkStatusBadge from '../components/MilkStatusBadge'
import OperatorDateRange from '../components/OperatorDateRange'
import RequestFeedback from '../components/RequestFeedback'
import OperatorRefresh from '../components/OperatorRefresh'
import OperatorRegistryStatus, { OPERATOR_ACTIVE_REGISTRY_KEY } from '../components/OperatorRegistryStatus'
import OperatorHealthPanel from '../components/OperatorHealthPanel'
import { getAnimals, getMilkRestrictions } from '../lib/api'
import { formatMilkTime, milkReferenceAt, MILK_END_UNKNOWN } from '../lib/milkRestrictions'
import { dateLabel, NOT_SPECIFIED } from '../lib/presentation'
import { currentOperatorRegistryUrl, OPERATOR_ANALYTICS_PATH, operatorChartUrl, operatorPassportUrl, operatorRefreshOptions, resetOperatorRegistryPage } from '../lib/operatorAnalytics'

const PAGE_SIZE = 30
const count = new Intl.NumberFormat('ru-RU')

export default function OperatorAnalyticsPage() {
  const [params] = useSearchParams()
  const list = ['view', 'search', 'offset', 'date_from', 'date_to'].some(key => params.has(key))
  return list ? <OperatorControlList /> : <OperatorHealthPanel />
}

function OperatorControlList() {
  const [params, setParams] = useSearchParams()
  const queryClient = useQueryClient()
  const previousImport = useRef<string | null | undefined>(undefined)
  const [changedRegistry, setChangedRegistry] = useState(false)
  const requestedView = params.get('view')
  const view = requestedView === 'restricted' || requestedView === 'review' || requestedView === 'registry' ? requestedView : 'attention'
  const registry = view === 'registry'
  const search = params.get('search') ?? ''
  const dateFrom = params.get('date_from') || ''
  const dateTo = params.get('date_to') || ''
  const isPeriod = !!(dateFrom || dateTo)
  const asOf = (isPeriod ? dateTo : params.get('as_of')) || undefined
  const importId = params.get('import_id') || undefined
  const rawOffset = Number(params.get('offset'))
  const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0
  const selected = params.get('animalId')
  const restrictionDates = isPeriod ? { date_from: dateFrom, date_to: dateTo, include_exited: true }
    : { at: milkReferenceAt(asOf) }
  const common = { import_id: importId, search: search || undefined, limit: PAGE_SIZE, offset }
  const restrictionFilter = view === 'review' ? { status: 'needs_review' as const }
    : view === 'restricted' ? { status: 'restricted' as const } : { attention_only: true }
  const restrictionQuery = useQuery({
    ...operatorRefreshOptions,
    queryKey: ['milk-restrictions', 'operator-control', common, restrictionDates, restrictionFilter],
    queryFn: () => getMilkRestrictions({ ...common, ...restrictionDates, ...restrictionFilter }),
    enabled: !registry,
  })
  const registryQuery = useQuery({
    ...operatorRefreshOptions,
    queryKey: ['animals', 'operator-control', common, asOf],
    queryFn: () => getAnimals({ ...common, as_of: asOf }),
    enabled: registry,
  })
  const query = registry ? registryQuery : restrictionQuery
  const page = query.data
  const restrictionPage = registry ? undefined : restrictionQuery.data
  const counts = restrictionPage?.counts
  const date = asOf ?? (registry ? registryQuery.data?.asOfDate : restrictionPage?.at.slice(0, 10))
  const views = [
    { id: 'attention', label: 'Все случаи', total: counts ? counts.restricted + counts.needs_review : undefined },
    { id: 'restricted', label: 'Подтверждённые', total: counts?.restricted },
    { id: 'review', label: 'Требуют уточнения', total: counts?.needs_review },
    { id: 'registry', label: 'Реестр животных' },
  ]
  const heading = view === 'registry' ? 'Животные в реестре'
    : view === 'review' ? 'Лечения требуют уточнения'
      : view === 'restricted' ? isPeriod ? 'Подтверждённые ограничения за период' : 'Действующие ограничения'
        : 'Ограничения и уточнения'
  const emptyMessage = offset ? 'На этой странице записей нет.'
    : !page?.importId ? 'Реестр ещё не загружен.'
      : registry ? 'По выбранным условиям животных нет.'
        : view === 'review' ? 'По выбранным условиям лечения для уточнения не найдены.'
          : view === 'restricted' ? 'Подтверждённых ограничений по выбранным условиям нет.'
            : 'По выбранным условиям ограничения и лечения для уточнения не найдены.'

  useEffect(() => {
    if (importId) {
      previousImport.current = undefined
      setChangedRegistry(false)
      return
    }
    if (!page || query.isFetching || query.isError) return
    const changed = previousImport.current !== undefined && previousImport.current !== page.importId
    previousImport.current = page.importId
    if (changed) setChangedRegistry(true)
    if ((changed && (offset > 0 || selected)) || (offset > 0 && offset >= page.total)) {
      setParams(previous => resetOperatorRegistryPage(previous), { replace: true })
    }
  }, [importId, offset, page, query.isError, query.isFetching, selected, setParams])

  function update(key: string, value: string) {
    const next = new URLSearchParams(params)
    if (key !== 'offset') {
      next.delete('offset')
      next.delete('animalId')
    }
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next)
  }

  function refresh() {
    void query.refetch({ cancelRefetch: false })
    if (importId) void queryClient.refetchQueries({ queryKey: OPERATOR_ACTIVE_REGISTRY_KEY, type: 'active' }, { cancelRefetch: false })
  }

  function changeDates(period: { from: string; to: string } | undefined, date?: string) {
    const next = resetOperatorRegistryPage(params)
    for (const key of ['as_of', 'date_from', 'date_to']) next.delete(key)
    if (period) {
      next.set('date_from', period.from)
      next.set('date_to', period.to)
    } else if (date) {
      next.set('as_of', date)
    }
    setParams(next)
  }

  return <div className="dashboard operator-control">
    <header className="page-heading operator-control-heading">
      <h1>На контроле</h1>
      <div className="operator-read-controls">
        <Link className="btn-secondary" to={operatorChartUrl(params)}>К графику</Link>
        <OperatorRegistryStatus pinnedImport={importId} currentUrl={currentOperatorRegistryUrl(OPERATOR_ANALYTICS_PATH, params)} />
        <OperatorRefresh updatedAt={query.dataUpdatedAt} refreshing={query.isFetching} onRefresh={refresh} />
      </div>
    </header>
    {!importId && changedRegistry && <p className="section-note operator-registry-context" role="status">Загружен новый активный реестр.</p>}

    <section className="panel operator-filters" aria-label="Фильтры контроля">
      <OperatorDateRange date={date} period={isPeriod ? { from: dateFrom, to: dateTo } : undefined}
        onDate={value => changeDates(undefined, value)} onPeriod={value => changeDates(value)} />
      <form className="registry-search" key={search} role="search" onSubmit={event => {
        event.preventDefault()
        update('search', String(new FormData(event.currentTarget).get('animal-search') ?? '').trim())
      }}>
        <Search size={18} aria-hidden="true" />
        <input className="input" name="animal-search" aria-label="Поиск по животному" placeholder="Номер, ИНЖ или кличка" defaultValue={search} />
        <button className="btn-primary" type="submit">Найти</button>
        {search && <button className="btn-secondary" type="button" onClick={() => update('search', '')}>Сбросить</button>}
      </form>
    </section>

    <div className="operator-views" role="group" aria-label="Что показать">
      {views.map(item => <button className="operator-view-button" type="button" key={item.id} aria-pressed={view === item.id}
        onClick={() => { if (view !== item.id) update('view', item.id) }}>
        {item.label}{item.total !== undefined && <span className="mono">{count.format(item.total)}</span>}
      </button>)}
    </div>

    {query.isPending && <p className="panel section-note" role="status">Загрузка записей…</p>}
    {query.error && <div className="panel section-note"><RequestFeedback message={page ? 'Не удалось обновить. Показаны последние полученные данные.' : 'Не удалось загрузить записи.'} error={query.error} onRetry={refresh} /></div>}
    {page && <section className="panel" aria-label={heading}>
      <div className="panel-heading operator-result-heading"><div><h2>{heading}</h2>
        {isPeriod && dateFrom && dateTo && <p className="operator-period-caption">
          {registry ? 'Реестр на конец периода · ' + dateLabel(dateTo) : dateLabel(dateFrom) + ' — ' + dateLabel(dateTo)}
        </p>}
      </div><p className="text-sm text-text-secondary">Животных · {count.format(page.total)}</p>
      </div>
      {restrictionPage && restrictionPage.unassignedTreatments > 0 && <div className="operator-unassigned">
        <p>{isPeriod ? 'Лечения без привязки на конец периода' : 'Лечения без привязки'} · <strong>{count.format(restrictionPage.unassignedTreatments)}</strong></p>
        <Link className="text-action" to={'/issues?' + new URLSearchParams({
          unassigned_treatments: 'true', ...(asOf ? { as_of: asOf } : {}),
          ...(importId ? { import_id: importId } : {}),
        })}>Посмотреть записи</Link>
      </div>}
      {page.items.length === 0
        ? <div className="section-note"><p>{emptyMessage}</p>
          {view === 'restricted' && !!counts?.needs_review && <button className="text-action mt-2" type="button" onClick={() => update('view', 'review')}>Открыть лечения, требующие уточнения</button>}
        </div>
        : <div className="passport-table-scroll" role="region" aria-label="Таблица контроля" tabIndex={0}>
          <table className="tbl operator-control-table">
            <thead><tr><th scope="col">Инв. номер</th><th scope="col">ИНЖ</th><th scope="col">Кличка</th><th scope="col">Группа</th>
              {!registry && <th scope="col">Ограничение по молоку</th>}<th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
            <tbody>{page.items.map(animal => <tr key={animal.id} className={animal.id === selected ? 'selected' : undefined}>
              <td className="mono">{animal.inventoryNumber || NOT_SPECIFIED}</td>
              <td className="mono">{animal.inj || NOT_SPECIFIED}</td>
              <th scope="row" className="operator-animal-name">{animal.name || NOT_SPECIFIED}</th>
              <td>{animal.currentGroup || NOT_SPECIFIED}</td>
              {'until' in animal && <td>
                {isPeriod && animal.status === 'restricted' ? <span className="badge-warn">Действовало в периоде</span> : <MilkStatusBadge status={animal.status} />}
                <div className="operator-period-restriction">
                  {animal.status === 'restricted' && <p>{animal.until ? 'Срок до ' + formatMilkTime(animal.until) : MILK_END_UNKNOWN}</p>}
                  {animal.status === 'restricted' && animal.hasUncertainty && <p className="text-xs text-text-secondary">Есть и неуточнённые лечения</p>}
                  <Link className="text-action" to={operatorPassportUrl(params, animal.id, 'health', animal.restrictionAt)}>
                    {animal.status === 'needs_review' ? 'Посмотреть причину' : animal.restrictionAt ? 'Открыть на ' + dateLabel(animal.restrictionAt.slice(0, 10)) : 'Открыть ограничение'}
                  </Link>
                </div>
              </td>}
              <td><Link className="text-action" to={operatorPassportUrl(params, animal.id, 'milk')} aria-label={'Открыть паспорт ' + (animal.name || animal.inventoryNumber || animal.inj || 'животного')}>Открыть паспорт</Link></td>
            </tr>)}</tbody>
          </table>
        </div>}
      {(offset > 0 || page.total > PAGE_SIZE) && <div className="pager">
        <span>{page.items.length ? count.format(offset + 1) + '–' + count.format(offset + page.items.length) + ' из ' + count.format(page.total) : 'Всего ' + count.format(page.total)}</span>
        <div>
          <button className="btn-secondary" type="button" disabled={!offset} onClick={() => update('offset', String(Math.max(0, offset - PAGE_SIZE)))}>Назад</button>
          <button className="btn-secondary" type="button" disabled={offset + PAGE_SIZE >= page.total} onClick={() => update('offset', String(offset + PAGE_SIZE))}>Далее</button>
        </div>
      </div>}
    </section>}
  </div>
}
