import { useQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import DateInput from '../components/DateInput'
import MilkStatusBadge from '../components/MilkStatusBadge'
import RequestFeedback from '../components/RequestFeedback'
import { getAnimals, getMilkRestrictions } from '../lib/api'
import { formatMilkTime, milkReferenceAt, MILK_END_UNKNOWN } from '../lib/milkRestrictions'
import { NOT_SPECIFIED } from '../lib/presentation'

const PAGE_SIZE = 30
const count = new Intl.NumberFormat('ru-RU')

export default function OperatorAnalyticsPage() {
  const [params, setParams] = useSearchParams()
  const registry = params.get('view') === 'registry'
  const search = params.get('search') ?? ''
  const asOf = params.get('as_of') || undefined
  const importId = params.get('import_id') || undefined
  const rawOffset = Number(params.get('offset'))
  const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0
  const selected = params.get('animalId')
  const at = milkReferenceAt(asOf)
  const common = { import_id: importId, search: search || undefined, limit: PAGE_SIZE, offset }
  const restrictionQuery = useQuery({
    queryKey: ['milk-restrictions', 'operator-control', common, at],
    queryFn: () => getMilkRestrictions({ ...common, status: 'restricted', at }),
    enabled: !registry,
  })
  const registryQuery = useQuery({
    queryKey: ['animals', 'operator-control', common, asOf],
    queryFn: () => getAnimals({ ...common, as_of: asOf }),
    enabled: registry,
  })
  const query = registry ? registryQuery : restrictionQuery
  const page = query.data
  const restrictionPage = registry ? undefined : restrictionQuery.data
  const date = asOf ?? (registry ? registryQuery.data?.asOfDate : restrictionPage?.at.slice(0, 10))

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

  function passportUrl(animalId: string, tab: 'milk' | 'health') {
    const passport = new URLSearchParams({ animalId, tab })
    const back = new URLSearchParams(params)
    back.set('animalId', animalId)
    if (date) {
      passport.set('as_of', date)
      back.set('as_of', date)
    }
    const dataset = page?.importId ?? importId
    if (dataset) {
      passport.set('import_id', dataset)
      back.set('import_id', dataset)
    }
    passport.set('control', back.toString())
    return '/animals?' + passport
  }

  return <div className="dashboard operator-control">
    <header className="page-heading">
      <div><h1>На контроле</h1><p>Действующие ограничения и переход к истории контрольных доек.</p></div>
      <label className="date-control"><span>Дата среза</span>
        <DateInput aria-label="Дата среза" value={date ?? ''} onValueChange={value => update('as_of', value)} />
      </label>
    </header>

    <section className="panel operator-filters" aria-label="Фильтры контроля">
      <form className="registry-search" key={search} role="search" onSubmit={event => {
        event.preventDefault()
        update('search', String(new FormData(event.currentTarget).get('animal-search') ?? '').trim())
      }}>
        <Search size={18} aria-hidden="true" />
        <input className="input" name="animal-search" aria-label="Поиск по животному" placeholder="Номер, ИНЖ или кличка" defaultValue={search} />
        <button className="btn-primary" type="submit">Найти</button>
        {search && <button className="btn-secondary" type="button" onClick={() => update('search', '')}>Сбросить</button>}
      </form>
      <label className="operator-view-label"><span className="sr-only">Что показать</span>
        <select className="select" value={registry ? 'registry' : 'restricted'} onChange={event => update('view', event.target.value === 'registry' ? 'registry' : '')}>
          <option value="restricted">Действующие ограничения</option>
          <option value="registry">Поиск по реестру</option>
        </select>
      </label>
    </section>

    {query.isPending && <p className="panel section-note" role="status">Загрузка записей…</p>}
    {query.error && <div className="panel section-note"><RequestFeedback message="Не удалось загрузить записи." error={query.error} onRetry={() => void query.refetch()} /></div>}
    {page && <section className="panel" aria-label={registry ? 'Животные в реестре' : 'Действующие ограничения'}>
      <div className="panel-heading"><h2>{registry ? 'Животные в реестре' : 'Действующие ограничения'}</h2>
        <p className="text-sm text-text-secondary">Животных · {count.format(page.total)}</p>
      </div>
      {!registry && restrictionPage && restrictionPage.unassignedTreatments > 0 && <p className="section-note text-sm">
        Лечения без подтверждённой привязки · {count.format(restrictionPage.unassignedTreatments)}.{' '}
        <Link className="text-action" to={'/issues?' + new URLSearchParams({
          unassigned_treatments: 'true', as_of: restrictionPage.at.slice(0, 10),
          ...(restrictionPage.importId ? { import_id: restrictionPage.importId } : {}),
        })}>Посмотреть записи</Link>
      </p>}
      {page.items.length === 0
        ? <p className="section-note">{offset ? 'На этой странице записей нет.' : !page.importId ? 'Реестр ещё не загружен.' : registry ? 'По выбранным условиям животных нет.' : 'По выбранным условиям действующих ограничений нет.'}</p>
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
                <MilkStatusBadge status={animal.status} />
                <Link className="text-action block mt-1" to={passportUrl(animal.id, 'health')}>{animal.until ? formatMilkTime(animal.until) : MILK_END_UNKNOWN}</Link>
              </td>}
              <td><Link className="text-action" to={passportUrl(animal.id, 'milk')} aria-label={'Открыть паспорт ' + (animal.name || animal.inventoryNumber || animal.inj || 'животного')}>Открыть паспорт</Link></td>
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
