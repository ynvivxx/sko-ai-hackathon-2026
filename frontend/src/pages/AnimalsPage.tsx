import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { BookOpen, ClipboardList, Pencil, Plus, Search, Tag, TriangleAlert, X } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import { getAnimals, getAnimal, getSourceRow } from '../lib/api'
import { dateLabel, FIELD_LABELS, NOT_SPECIFIED } from '../lib/presentation'
import { eventTypesForRole } from '../lib/roles'
import { useAuth } from '../contexts/AuthContext'
import PassportEventSection from '../components/PassportEventSection'
import PassportMilkRestrictions from '../components/PassportMilkRestrictions'
import { PASSPORT_TABS, passportTab, type PassportTab } from '../lib/passportSections'
import PassportEditor from '../components/PassportEditor'

const PAGE_SIZE = 30
const statusLabels: Record<string, string> = { active: 'В стаде', exited: 'Выбыло', unknown: 'Статус не определён' }
function PassportTabs({ tab, onTab }: { tab: PassportTab; onTab: (key: PassportTab['key']) => void }) {
  return <div className="panel passport-tabs" role="tablist" aria-label="Разделы паспорта" onKeyDown={event => {
    const current = PASSPORT_TABS.indexOf(tab)
    const next = {
      ArrowLeft: (current + PASSPORT_TABS.length - 1) % PASSPORT_TABS.length,
      ArrowRight: (current + 1) % PASSPORT_TABS.length,
      Home: 0,
      End: PASSPORT_TABS.length - 1,
    }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const key = PASSPORT_TABS[next].key
    event.currentTarget.querySelector<HTMLButtonElement>('#passport-tab-' + key)?.focus()
    onTab(key)
  }}>
    {PASSPORT_TABS.map(item => <button key={item.key} id={'passport-tab-' + item.key} type="button" role="tab"
      aria-selected={item.key === tab.key} aria-controls="passport-section" tabIndex={item.key === tab.key ? 0 : -1} onClick={() => onTab(item.key)}>
      {item.label}
    </button>)}
  </div>
}

function Status({ category }: { category: string }) {
  return <span className={'animal-status status-' + category}><span aria-hidden="true" />{statusLabels[category] ?? statusLabels.unknown}</span>
}

function SourceRowPanel({ sourceRowId, onClose }: { sourceRowId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const query = useQuery({ queryKey: ['source-row', sourceRowId], queryFn: () => getSourceRow(sourceRowId) })

  return <dialog ref={dialog} className="source-dialog" aria-labelledby="source-row-title" onClose={onClose} onClick={event => {
    if (event.currentTarget === event.target) event.currentTarget.close()
  }}>
    <div className="source-body">
      <div className="panel-heading"><h2 id="source-row-title">Исходная запись</h2><button className="icon-button" aria-label="Закрыть исходную запись" onClick={() => dialog.current?.close()}><X size={20} aria-hidden="true" /></button></div>
      {query.isLoading && <p className="section-note" role="status">Загрузка записи…</p>}
      {query.error && <div className="section-note"><p role="alert" className="text-err-text">{query.error.message}</p><button className="btn-secondary mt-3" onClick={() => void query.refetch()}>Повторить</button></div>}
      {query.data && <div className="section-note">
        <p className="mb-3">Лист «{query.data.sheet}» · строка {query.data.physicalRow}</p>
        <table className="tbl"><tbody>{Object.entries(query.data.values).map(([field, value]) => <tr key={field}>
          <th scope="row">{field}</th><td>{value == null || value === '' ? 'Не указано' : String(value)}</td>
        </tr>)}</tbody></table>
      </div>}
    </div>
  </dialog>
}

function PassportPanel({ animalId, asOf, importId, tab, eventOffset, onTab, onEventOffset }: {
  animalId: string
  asOf?: string
  importId?: string
  tab: PassportTab
  eventOffset: number
  onTab: (key: PassportTab['key']) => void
  onEventOffset: (offset: number) => void
}) {
  const { user } = useAuth()
  const canEdit = user?.role === 'zootechnician'
  const canAddEvent = eventTypesForRole(user?.role).length > 0
  const [editing, setEditing] = useState(false)
  const [sourceRowId, setSourceRowId] = useState<string | null>(null)
  const passportQuery = useQuery({ queryKey: ['animal', animalId, asOf, importId], queryFn: () => getAnimal(animalId, { as_of: asOf, import_id: importId }) })
  if (passportQuery.isLoading) return <p className="panel section-note" role="status">Загрузка паспорта…</p>
  if (passportQuery.error) return <div className="panel section-note"><p role="alert" className="text-err-text">Не удалось получить паспорт. {passportQuery.error.message}</p><button className="btn-secondary mt-3" onClick={() => void passportQuery.refetch()}>Повторить</button></div>
  const passport = passportQuery.data
  if (!passport) return null

  const { identity, computedState: state } = passport
  const missing = passport.completeness.missing
  const corrections = identity.corrections ?? []
  const conflicts = Object.entries(identity.conflicts ?? {})
  const invalidNumbers = passport.problems.filter(problem => problem.code === 'INVALID_NUMBER')
  const fields = [
    ['Дата рождения', identity.birthDate && dateLabel(identity.birthDate), identity.birthDate && (corrections.some(item => item.field === 'birth_date') ? 'Исправлено сотрудником' : 'Из реестра')],
    ['Порода', identity.breed],
    ['Пол', identity.sex],
    ['Мать', identity.mother],
    ['Отец', identity.father],
  ]

  return <div className="passport-stack">
    <section className="panel passport-identity" aria-labelledby="animal-name">
      <div className="identity-top">
        <span className="identity-mark"><Tag size={29} strokeWidth={1.65} aria-hidden="true" /></span>
        <div className="identity-name"><p>Цифровой паспорт</p><h2 id="animal-name">{identity.name || (identity.inventoryNumber ? 'Животное № ' + identity.inventoryNumber : 'Животное без клички')}</h2>{!identity.name && <p>Кличка · {NOT_SPECIFIED}</p>}</div>
        <Status category={state.statusCategory} />
      </div>
      <dl className="identity-data">
        <div><dt>ИНЖ</dt><dd>{identity.inj || NOT_SPECIFIED}</dd></div>
        <div><dt>Инв. номер</dt><dd>{identity.inventoryNumber || NOT_SPECIFIED}</dd></div>
        <div><dt>Текущая группа</dt><dd>{state.currentGroup || NOT_SPECIFIED}</dd></div>
      </dl>
      {state.exitDetails && <p className="text-sm mb-3">Выбытие {dateLabel(state.exitDetails.date)}{state.exitDetails.exitType && ' · ' + state.exitDetails.exitType}{state.exitDetails.reason && ' · ' + state.exitDetails.reason}</p>}
      <div className="identity-footer">
        <p>Состояние на <time dateTime={state.asOfDate}>{dateLabel(state.asOfDate)}</time></p>
        <div className="identity-actions">
          {canEdit && <button className="btn-secondary" type="button" aria-expanded={editing} onClick={() => setEditing(!editing)}><Pencil size={15} aria-hidden="true" />Исправить сведения</button>}
          {canAddEvent && <Link className="btn-primary" to={'/events?animalId=' + encodeURIComponent(passport.id)}><Plus size={17} aria-hidden="true" />Добавить событие</Link>}
        </div>
      </div>
    </section>
    {editing && <PassportEditor passport={passport} onClose={() => setEditing(false)} />}
    <PassportTabs tab={tab} onTab={onTab} />
    <div id="passport-section" className="passport-tab-panel" role="tabpanel" aria-labelledby={'passport-tab-' + tab.key} tabIndex={0}>
    {tab.key === 'overview' ? <section className="panel passport-profile">
      <div className="panel-heading"><h2><ClipboardList size={19} aria-hidden="true" /> Сведения и происхождение</h2></div>
      <dl className="profile-fields">{fields.map(([label, value, source]) => <div key={label}>
        <dt>{label}</dt><dd className={clsx(!value && 'text-text-muted')}>{value || NOT_SPECIFIED}</dd>
        {source && <dd className="profile-source">{source}</dd>}
      </div>)}</dl>
      {missing.length > 0 && <div className="passport-notice">
        <TriangleAlert size={18} aria-hidden="true" />
        <div><strong>Есть пропуски в реестре</strong><p>{missing.map(code => FIELD_LABELS[code] ?? code).join(', ')}.</p></div>
      </div>}
      {conflicts.length > 0 && <div className="passport-notice is-error"><TriangleAlert size={18} aria-hidden="true" /><div><strong>В источниках есть противоречия</strong>{conflicts.map(([field, values]) => <p key={field}>{FIELD_LABELS[field] ?? field}: {values.map(String).join(' / ')}</p>)}</div></div>}
      {!!state.contradictions?.length && <div className="passport-notice"><TriangleAlert size={18} aria-hidden="true" /><div>{state.contradictions.map((item, index) => <p key={index}>{item}</p>)}</div></div>}
      {invalidNumbers.length > 0 && <details className="passport-detail"><summary>Числовые показатели для проверки ({invalidNumbers.length})</summary>{invalidNumbers.map(problem => <div className="mt-2" key={problem.id}><p>{problem.message}</p>{problem.source?.sourceRowId && <button className="text-action" onClick={() => setSourceRowId(String(problem.source?.sourceRowId))}>Открыть исходную строку</button>}</div>)}</details>}
      {corrections.length > 0 && <details className="passport-detail"><summary>Исправления сотрудников ({corrections.length})</summary>{corrections.map(item => <p className="mt-2" key={item.field}>{FIELD_LABELS[item.field] ?? item.field}: {item.value || 'не указано'} · {item.updated_by} · {dateLabel(item.updated_at)}. Основание: {item.note}</p>)}</details>}
    </section> : <>
      {tab.key === 'health' && <PassportMilkRestrictions animal={{ id: passport.id, inventoryNumber: identity.inventoryNumber, name: identity.name, inj: identity.inj }}
        importId={importId} asOf={asOf} onSource={setSourceRowId} />}
      <PassportEventSection animal={{ id: passport.id, inventoryNumber: identity.inventoryNumber, name: identity.name, inj: identity.inj }}
        importId={importId} tab={tab} offset={eventOffset} onOffset={onEventOffset} onSource={setSourceRowId} />
    </>}
    </div>
    {sourceRowId && <SourceRowPanel sourceRowId={sourceRowId} onClose={() => setSourceRowId(null)} />}
  </div>
}

function RegistrySearch({ search, onSearch }: { search: string; onSearch: (value: string) => void }) {
  const [input, setInput] = useState(search)
  return <form className="registry-search" role="search" onSubmit={event => { event.preventDefault(); onSearch(input.trim()) }}>
    <Search size={18} aria-hidden="true" />
    <input aria-label="Номер, ИНЖ или кличка" placeholder="Номер, ИНЖ или кличка" className="input" value={input} onChange={event => setInput(event.target.value)} />
    <button className="btn-primary">Найти</button>
  </form>
}

export default function AnimalsPage() {
  const [params, setParams] = useSearchParams()
  const search = params.get('search') ?? ''
  const selectedId = params.get('animalId')
  const tab = passportTab(params.get('tab'))
  const requestedEventOffset = Number(params.get('event_offset'))
  const eventOffset = Number.isSafeInteger(requestedEventOffset) && requestedEventOffset > 0 ? requestedEventOffset : 0
  const offset = Math.max(0, Number(params.get('offset')) || 0)
  const passportRegion = useRef<HTMLElement>(null)
  useEffect(() => {
    if (selectedId && window.matchMedia('(max-width: 800px)').matches) passportRegion.current?.focus()
  }, [selectedId])

  const filters = {
    as_of: params.get('as_of') || undefined,
    import_id: params.get('import_id') || undefined,
    status: params.get('status') || undefined,
    group: params.get('group') ?? undefined,
    incomplete: params.has('incomplete') ? params.get('incomplete') === 'true' : undefined,
    needs_review: params.has('needs_review') ? params.get('needs_review') === 'true' : undefined,
    without_history: params.has('without_history') ? params.get('without_history') === 'true' : undefined,
  }
  const filterNames = [
    filters.group && 'Группа: ' + filters.group,
    filters.incomplete && 'Неполные реквизиты',
    filters.needs_review && 'Открытые замечания',
    filters.without_history && 'Без подтверждённой истории',
  ].filter(Boolean)
  const query = useQuery({ queryKey: ['animals', search, offset, filters], queryFn: () => getAnimals({ ...filters, search, limit: PAGE_SIZE, offset }) })
  const data = query.data
  const changeList = (key: string, value: string) => {
    const next = new URLSearchParams(params)
    next.delete('offset')
    next.delete('animalId')
    next.delete('tab')
    next.delete('event_offset')
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next)
  }
  const changeTab = (key: PassportTab['key']) => {
    if (key === tab.key) return
    const next = new URLSearchParams(params)
    next.set('tab', key)
    next.delete('event_offset')
    setParams(next)
  }
  const changeEventOffset = (pageOffset: number) => {
    const next = new URLSearchParams(params)
    if (pageOffset > 0) next.set('event_offset', String(pageOffset))
    else next.delete('event_offset')
    setParams(next)
  }
  const setOffset = (pageOffset: number) => {
    const next = new URLSearchParams(params)
    next.set('offset', String(pageOffset))
    setParams(next)
  }

  return <div>
    <div className="page-heading registry-heading"><div><h1>Паспорта животных</h1><p>Поиск по кличке, ИНЖ или инвентарному номеру</p></div></div>
    <div className={clsx('registry-grid', selectedId && 'passport-is-open')}>
      <section className="panel registry-list" aria-label="Реестр животных">
        <div className="registry-toolbar">
          <RegistrySearch key={search} search={search} onSearch={value => changeList('search', value)} />
          <select className="select" aria-label="Статус животного" value={filters.status ?? ''} onChange={event => changeList('status', event.target.value)}>
            <option value="">Все статусы</option>{Object.entries(statusLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            {filters.status && !statusLabels[filters.status] && <option value={filters.status}>{filters.status}</option>}
          </select>
          {filterNames.length > 0 && <div className="registry-filters">{filterNames.map(label => <span className="badge-neutral" key={String(label)}>{label}</span>)}<button className="text-action" type="button" onClick={() => {
            const next = new URLSearchParams(params)
            for (const key of ['group', 'incomplete', 'needs_review', 'without_history', 'offset', 'animalId', 'tab', 'event_offset']) next.delete(key)
            setParams(next)
          }}>Сбросить отбор</button></div>}
        </div>
        {query.isLoading && <p className="section-note" role="status">Загрузка реестра…</p>}
        {query.error && <div className="section-note"><p className="text-err-text" role="alert">Не удалось загрузить список</p><button className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
        {data && <div className="registry-count"><span>Найдено {data.total.toLocaleString('ru-RU')}</span>{search && <button className="text-action" onClick={() => changeList('search', '')}>Очистить поиск</button>}</div>}
        {data?.items.length === 0 && <p className="section-note">{data.importId ? 'Совпадений нет. Проверьте номер, ИНЖ или кличку.' : 'Реестр ещё не загружен.'}</p>}
        <ul className="registry-rows">
          {data?.items.map(animal => <li key={animal.id}>
            <button className="registry-row" aria-pressed={selectedId === animal.id} onClick={() => {
              if (selectedId === animal.id) return
              const next = new URLSearchParams(params)
              next.set('animalId', animal.id)
              next.delete('event_offset')
              setParams(next)
            }}>
              <span className="registry-mark"><Tag size={16} aria-hidden="true" /></span>
              <span className="registry-person"><strong>{animal.name || (animal.inventoryNumber ? '№ ' + animal.inventoryNumber : 'Без клички')}</strong><span>{animal.name && animal.inventoryNumber && '№ ' + animal.inventoryNumber + ' · '}{animal.inj || 'ИНЖ не указан'}</span>
                {!!animal.missing.length && <small>Есть пропуски</small>}</span>
              <Status category={animal.statusCategory} />
            </button>
          </li>)}
        </ul>
        {(data?.total ?? 0) > PAGE_SIZE && <div className="pager"><span>{offset + 1}–{Math.min(offset + PAGE_SIZE, data?.total ?? 0)}</span><div>
          <button className="btn-secondary" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Назад</button>
          <button className="btn-secondary" disabled={offset + PAGE_SIZE >= (data?.total ?? 0)} onClick={() => setOffset(offset + PAGE_SIZE)}>Далее</button>
        </div></div>}
      </section>
      <section className="passport-region" ref={passportRegion} tabIndex={-1} aria-label="Паспорт животного">{selectedId ? <>
        <button className="btn-secondary mobile-back" onClick={() => {
          const next = new URLSearchParams(params)
          for (const key of ['animalId', 'tab', 'event_offset']) next.delete(key)
          setParams(next)
        }}>К списку паспортов</button>
        <PassportPanel key={[selectedId, filters.as_of, filters.import_id].join('/')} animalId={selectedId} asOf={filters.as_of ?? data?.asOfDate}
          importId={filters.import_id ?? data?.importId ?? undefined} tab={tab} eventOffset={eventOffset} onTab={changeTab} onEventOffset={changeEventOffset} />
      </> : <div className="panel empty-state passport-empty"><span className="metric-icon green"><BookOpen size={21} aria-hidden="true" /></span><h2>Выберите животное</h2><p>В паспорте будут видны ИНЖ, происхождение, текущая группа и события.</p></div>}</section>
    </div>
  </div>
}
