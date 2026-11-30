import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, ClipboardList, Pencil, Plus, Search, Tag, TriangleAlert } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import { ApiError, getAnimals, getAnimal, getHerdSummary, getImports } from '../lib/api'
import { dateLabel, FIELD_LABELS, NOT_SPECIFIED } from '../lib/presentation'
import { eventActionLabel, eventTypesForAnimal, sexCategory } from '../lib/roles'
import { useAuth } from '../contexts/AuthContext'
import PassportEventSection from '../components/PassportEventSection'
import PassportMilkRestrictions from '../components/PassportMilkRestrictions'
import { maleSexReviewTypes, passportTab, passportTabs, type PassportTab } from '../lib/passportSections'
import PassportEditor from '../components/PassportEditor'
import LactationsPanel from '../components/LactationsPanel'
import RegistryEmptyState from '../components/RegistryEmptyState'
import RequestFeedback from '../components/RequestFeedback'
import SourceRowPanel from '../components/SourceRowPanel'
import { currentOperatorRegistryUrl, OPERATOR_ANALYTICS_PATH, operatorControlReturn, operatorRefreshOptions, resetOperatorRegistryPage } from '../lib/operatorAnalytics'
import OperatorRefresh from '../components/OperatorRefresh'
import OperatorRegistryStatus, { OPERATOR_ACTIVE_REGISTRY_KEY } from '../components/OperatorRegistryStatus'

const PAGE_SIZE = 30
const statusLabels: Record<string, string> = { active: 'В стаде', exited: 'Выбыло', unknown: 'Статус не определён' }
function PassportTabs({ tab, onTab, male }: { tab: PassportTab; onTab: (key: PassportTab['key']) => void; male: boolean }) {
  const tabs = passportTabs(male)
  return <div className="panel passport-tabs" role="tablist" aria-label="Разделы паспорта" onKeyDown={event => {
    const current = tabs.indexOf(tab)
    const next = {
      ArrowLeft: (current + tabs.length - 1) % tabs.length,
      ArrowRight: (current + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const key = tabs[next].key
    event.currentTarget.querySelector<HTMLButtonElement>('#passport-tab-' + key)?.focus()
    onTab(key)
  }}>
    {tabs.map(item => <button key={item.key} id={'passport-tab-' + item.key} type="button" role="tab"
      aria-selected={item.key === tab.key} aria-controls="passport-section" tabIndex={item.key === tab.key ? 0 : -1} onClick={() => onTab(item.key)}>
      {item.label}
    </button>)}
  </div>
}

function Status({ category }: { category: string }) {
  return <span className={'animal-status status-' + category}><span aria-hidden="true" />{statusLabels[category] ?? statusLabels.unknown}</span>
}

function PassportPanel({ animalId, asOf: registryAsOf, importId: registryImportId, tab: requestedTab, eventOffset, onTab, onEventOffset, onRegistryRefresh }: {
  animalId: string
  asOf?: string
  importId?: string
  tab: PassportTab
  eventOffset: number
  onTab: (key: PassportTab['key']) => void
  onEventOffset: (offset: number) => void
  onRegistryRefresh: () => Promise<unknown>
}) {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const queryClient = useQueryClient()
  const operator = user?.role === 'operator'
  const pinnedImport = params.get('import_id') || undefined
  const controlBack = operator ? operatorControlReturn(params.get('control')) : undefined
  const [heldScope, setHeldScope] = useState<{ asOf?: string; importId?: string }>()
  const { asOf, importId } = heldScope ?? { asOf: registryAsOf, importId: registryImportId }
  const oldImport = useRef(importId)
  const [refreshing, setRefreshing] = useState(false)
  const [editing, setEditing] = useState(false)
  const [saved, setSaved] = useState(false)
  const [currentDay] = useState(() => new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10))
  const [sourceRowId, setSourceRowId] = useState<string | null>(null)
  const passportQuery = useQuery({
    ...(operator ? operatorRefreshOptions : {}),
    queryKey: ['animal', animalId, asOf, importId],
    queryFn: () => getAnimal(animalId, { as_of: asOf, import_id: importId }),
  })
  const needsActiveImport = !!importId && (user?.role === 'zootechnician' || user?.role === 'veterinarian')
  const importsQuery = useQuery({ queryKey: ['imports'], queryFn: getImports, enabled: needsActiveImport })
  const listedActive = importsQuery.data?.find(item => item.isActive)?.id
  const herdQuery = useQuery({ queryKey: ['herd', undefined], queryFn: () => getHerdSummary({}), enabled: needsActiveImport && importsQuery.isSuccess && !listedActive })
  const activeImportId = listedActive ?? herdQuery.data?.importId
  const currentImport = !importId || activeImportId === importId
  const importCheckError = needsActiveImport ? (importsQuery.error ?? (listedActive ? null : herdQuery.error)) : null
  const importCheckComplete = !needsActiveImport || !!activeImportId
  useEffect(() => {
    const changed = operator && !pinnedImport && oldImport.current && oldImport.current !== importId
    oldImport.current = importId
    if (changed && ['lactation', 'lactation_offset', 'event_offset'].some(key => params.has(key))) {
      const next = new URLSearchParams(params)
      for (const key of ['lactation', 'lactation_offset', 'event_offset']) next.delete(key)
      setParams(next, { replace: true })
    }
  }, [operator, pinnedImport, importId, params, setParams])

  async function refresh() {
    setRefreshing(true)
    try {
      const request = { cancelRefetch: false }
      await Promise.all([
        onRegistryRefresh(),
        passportQuery.refetch(request),
        queryClient.refetchQueries({ queryKey: ['animal-events', animalId], type: 'active' }, request),
        queryClient.refetchQueries({ queryKey: ['milk-restrictions', 'animal', animalId], type: 'active' }, request),
        queryClient.refetchQueries({ queryKey: OPERATOR_ACTIVE_REGISTRY_KEY, type: 'active' }, request),
      ])
    } finally {
      setRefreshing(false)
    }
  }

  const passport = passportQuery.data
  const missing = operator && (passport ? passport.inSelectedRegistry === false || Object.keys(passport.identity).length === 0
    : passportQuery.error instanceof ApiError && passportQuery.error.status === 404)
  if (missing) {
    const list = resetOperatorRegistryPage(params)
    const back = operatorControlReturn(params.get('control'), true) || (list.size ? '/animals?' + list : '/animals')
    return <section className="panel section-note">
      <p>{pinnedImport ? 'Этого животного нет в выбранном реестре.' : 'Этого животного нет в текущем реестре.'}</p>
      <Link className="text-action" to={back}>Вернуться к поиску</Link>
    </section>
  }
  if (passportQuery.isLoading) return <p className="panel section-note" role="status">Загрузка паспорта…</p>
  if (passportQuery.error && (!passport || !operator)) return <div className="panel section-note"><RequestFeedback message="Не удалось получить паспорт." error={passportQuery.error} onRetry={() => void passportQuery.refetch()} /></div>
  if (!passport) return null

  const { identity, computedState: state } = passport
  const male = !heldScope && sexCategory(identity.sex) === 'male' && !identity.conflicts?.sex && !identity.conflicts?.['Пол']
  const tab = passportTab(requestedTab.key, male)
  const referenceAt = operator ? params.get('milk_at') : null
  const milkAt = referenceAt && referenceAt.slice(0, 10) === asOf ? referenceAt : undefined
  const animal = { id: passport.id, inventoryNumber: identity.inventoryNumber, name: identity.name, inj: identity.inj }
  const canEdit = user?.role === 'zootechnician' && currentImport && (!asOf || asOf === currentDay)
  const canAddEvent = eventTypesForAnimal(user?.role, identity.sex).length > 0
  const corrections = identity.corrections ?? []
  const conflicts = Object.entries(identity.conflicts ?? {})
  const identityConflicts = conflicts.filter(([field]) => ['inventory_number', 'Инвентарный номер', 'Инв. №', 'inj', 'ИНЖ', 'sex', 'Пол'].includes(field))
  const editableConflict = identityConflicts.some(([field]) => !['inj', 'ИНЖ'].includes(field))
  const otherConflicts = conflicts.filter(conflict => !identityConflicts.includes(conflict))
  const maleEventConflict = male && passport.events?.some(event => maleSexReviewTypes.includes(event.type))
  const checkUrl = '/issues?' + new URLSearchParams({ animal_id: animal.id, ...(importId ? { import_id: importId } : {}), ...(asOf ? { as_of: asOf } : {}) })
  const hasDetails = !!(state.historicalNote || state.contradictions.length || otherConflicts.length || passport.registrySources?.length || passport.problems.some(problem => problem.code === 'INVALID_NUMBER') || passport.parentReferences?.mother.display || passport.parentReferences?.father.display)
  const fields = [
    ['Дата рождения', identity.birthDate && dateLabel(identity.birthDate)],
    ['Порода', identity.breed],
    ['Пол', identity.sex],
    ['Мать', passport.parentReferences?.mother.display ?? identity.mother],
    ['Отец', passport.parentReferences?.father.display ?? identity.father],
  ]
  const group = state.currentGroup && !['не указана', 'не указан'].includes(state.currentGroup.trim().toLowerCase()) ? state.currentGroup : NOT_SPECIFIED
  const edit = () => { setSaved(false); setEditing(true) }
  const onDraftChange = operator ? (open: boolean) => setHeldScope(open ? { asOf, importId } : undefined) : undefined

  return <div className="passport-stack">
    <section className="panel passport-identity" aria-labelledby="animal-name">
      <div className="identity-top">
        <span className="identity-mark"><Tag size={29} strokeWidth={1.65} aria-hidden="true" /></span>
        <div className="identity-name"><h2 id="animal-name">{identity.name || (identity.inventoryNumber ? 'Животное № ' + identity.inventoryNumber : 'Животное')}</h2>{!identity.name && <p>Кличка · {NOT_SPECIFIED}</p>}</div>
        <Status category={state.statusCategory} />
      </div>
      <dl className="identity-data">
        <div><dt>ИНЖ</dt><dd>{identity.inj || NOT_SPECIFIED}</dd></div>
        <div><dt>Инв. номер</dt><dd>{identity.inventoryNumber || NOT_SPECIFIED}</dd></div>
        <div><dt>Группа</dt><dd>{group}</dd></div>
      </dl>
      <p className="identity-meta">Состояние на <time dateTime={state.asOfDate}>{dateLabel(state.asOfDate)}</time>
        {state.exitDetails && <> · Выбытие {dateLabel(state.exitDetails.date)}</>}
      </p>
      {operator && <OperatorRefresh label="Паспорт обновлён" updatedAt={passportQuery.dataUpdatedAt}
        refreshing={refreshing || passportQuery.isFetching} onRefresh={() => void refresh()} />}
      {operator && passportQuery.isRefetchError && <RequestFeedback message="Не удалось обновить паспорт. Показаны последние полученные данные."
        error={passportQuery.error} onRetry={() => void refresh()} />}
      {heldScope && registryImportId !== heldScope.importId && <p className="identity-meta">Активный реестр сменился. Паспорт обновится после закрытия формы.</p>}
      {controlBack && tab.key !== 'milk' && <Link className="text-action" to={controlBack}>К контролю</Link>}
      {!male && <PassportMilkRestrictions animal={animal} importId={importId} asOf={asOf} referenceAt={milkAt}
        showAll={tab.key === 'health'} currentImport={currentImport} onSource={setSourceRowId} />}
      {identityConflicts.length > 0 && <section className="passport-priority passport-priority--review">
        <h3 className="passport-priority-title"><TriangleAlert size={17} aria-hidden="true" />
          {identityConflicts.length === 1 ? (FIELD_LABELS[identityConflicts[0][0]] ?? identityConflicts[0][0]) + ' — требуется уточнение' : 'Идентификация требует уточнения'}
        </h3>
        {canEdit && editableConflict ? <button className="btn-secondary" type="button" onClick={edit}>Уточнить</button>
          : <p className="text-sm">{user?.role === 'zootechnician' ? 'Сверьте исходный реестр.' : 'Требуется уточнение зоотехника.'}</p>}
        <details className="disclosure"><summary>Подробнее</summary>
          <ul>{identityConflicts.map(([field, values]) => <li key={field}>{FIELD_LABELS[field] ?? field}: {values.map(String).join(' / ')}</li>)}</ul>
          {passport.registrySources?.map(source => <button type="button" key={source.id} className="text-action mr-3" onClick={() => setSourceRowId(String(source.id))}>{source.sheet} · строка {source.row}</button>)}
        </details>
      </section>}
      {maleEventConflict && <div className="passport-priority passport-priority--review">
        <strong>События требуют сверки с полом животного</strong>
        <Link className="text-action" to={checkUrl + '&sex_review=true'}>Открыть записи в проверке данных</Link>
      </div>}
      {(canEdit || canAddEvent || user?.role === 'zootechnician') && <div className="identity-actions">
        {canEdit && !(identityConflicts.length > 0 && editableConflict) && <button className="btn-secondary" type="button" aria-expanded={editing} onClick={() => editing ? setEditing(false) : edit()}><Pencil size={15} aria-hidden="true" />Исправить сведения</button>}
        {user?.role === 'zootechnician' && !canEdit && importCheckComplete && <Link className="text-action" to={'/animals?animalId=' + encodeURIComponent(animal.id)}>Открыть текущий паспорт</Link>}
        {canAddEvent && <Link className="btn-primary" to={'/events?animalId=' + encodeURIComponent(animal.id)}><Plus size={17} aria-hidden="true" />{eventActionLabel(user?.role)}</Link>}
      </div>}
      {importCheckError && <RequestFeedback message="Не удалось проверить активный реестр." error={importCheckError}
        onRetry={() => { void (importsQuery.error ? importsQuery.refetch() : herdQuery.refetch()) }} />}
      {saved && <p className="manual-event-notice" role="status">Сведения паспорта сохранены.</p>}
    </section>
    {editing && <PassportEditor passport={passport} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); setSaved(true) }} />}
    <PassportTabs tab={tab} onTab={onTab} male={male} />
    <div id="passport-section" className="passport-tab-panel" role="tabpanel" aria-labelledby={'passport-tab-' + tab.key} tabIndex={0}>
      {tab.key === 'overview' ? <section className="panel passport-profile">
        <div className="panel-heading"><h2><ClipboardList size={19} aria-hidden="true" /> Происхождение и сведения</h2></div>
        <dl className="profile-fields">{fields.map(([label, value]) => <div key={label}>
          <dt>{label}</dt><dd className={clsx(!value && 'text-text-muted')}>{value || NOT_SPECIFIED}</dd>
        </div>)}</dl>
        {hasDetails && <details className="passport-detail disclosure"><summary>Источники и пояснения</summary>
          {identity.birthDate && <p>Дата рождения · {corrections.some(item => item.field === 'birth_date') ? 'исправлена сотрудником' : 'из реестра'}</p>}
          {state.historicalNote && <p>{state.historicalNote}</p>}
          {([...state.contradictions, ...otherConflicts.map(([field, values]) => (FIELD_LABELS[field] ?? field) + ': ' + values.map(String).join(' / '))]).map((message, index) => <p key={index}>{message}</p>)}
          {(['mother', 'father'] as const).map(field => {
            const ref = passport.parentReferences?.[field]
            return ref?.display && <p key={field}>{FIELD_LABELS[field]} · {ref.candidateCount ? 'Кандидатов: ' + ref.candidateCount + '. Родство требует подтверждения.' : 'Соответствие в справочнике не найдено.'}
              {ref.candidates.map(candidate => candidate.kind === 'animal' ? <Link className="text-action ml-2" key={candidate.id} to={'/animals?animalId='+encodeURIComponent(candidate.id)}>{candidate.label}</Link> : <span className="ml-2" key={candidate.id}>{candidate.label}</span>)}
            </p>
          })}
          {passport.registrySources?.map(source => <button type="button" key={source.id} className="text-action mr-3" onClick={() => setSourceRowId(String(source.id))}>{source.sheet} · строка {source.row}</button>)}
          {passport.problems.some(problem => problem.code === 'INVALID_NUMBER') && <Link className="text-action" to={checkUrl + '&code=INVALID_NUMBER'}>Числовые показатели на проверке</Link>}
        </details>}
        {corrections.length > 0 && <details className="passport-detail disclosure"><summary>История исправлений · {corrections.length}</summary>
          {corrections.map(item => <p key={item.field}>{FIELD_LABELS[item.field] ?? 'Поле паспорта'} · {item.value || NOT_SPECIFIED} · {item.updated_by} · {dateLabel(item.updated_at)}. Основание: {item.note}</p>)}
        </details>}
      </section> : tab.key === 'milk' ? <LactationsPanel animal={animal} importId={importId} asOf={asOf} onSource={setSourceRowId} onDraftChange={onDraftChange} />
        : <PassportEventSection animal={animal} importId={importId} asOf={asOf} tab={tab} offset={eventOffset} onOffset={onEventOffset} onSource={setSourceRowId} onDraftChange={onDraftChange} />}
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
  const { user } = useAuth()
  const operator = user?.role === 'operator'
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
  const query = useQuery({
    ...(operator ? operatorRefreshOptions : {}),
    queryKey: ['animals', search, offset, filters],
    queryFn: () => getAnimals({ ...filters, search, limit: PAGE_SIZE, offset }),
  })
  const data = query.data
  if (data && !data.importId && !selectedId) return <RegistryEmptyState />
  const operatorBack = operator ? operatorControlReturn(params.get('control')) : undefined
  const currentUrl = operatorBack
    ? currentOperatorRegistryUrl(OPERATOR_ANALYTICS_PATH, new URLSearchParams(operatorBack.split('?')[1]))
    : currentOperatorRegistryUrl('/animals', params)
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
    <div className="page-heading registry-heading"><h1>Паспорта животных</h1></div>
    {operator && <div className="operator-passport-registry">
      <OperatorRegistryStatus pinnedImport={filters.import_id} currentUrl={currentUrl} />
    </div>}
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
        {query.error && <div className="section-note"><RequestFeedback message="Не удалось загрузить реестр." error={query.error} onRetry={() => void query.refetch()} /></div>}
        {data && <div className="registry-count"><span>Найдено {data.total.toLocaleString('ru-RU')}</span>{search && <button className="text-action" onClick={() => changeList('search', '')}>Очистить поиск</button>}</div>}
        {data?.items.length === 0 && <p className="section-note">{data.importId ? 'Совпадений нет. Проверьте номер, ИНЖ или кличку.' : 'Реестр ещё не загружен.'}</p>}
        <ul className="registry-rows">
          {data?.items.map(animal => <li key={animal.id}>
            <button className="registry-row" aria-pressed={selectedId === animal.id} onClick={() => {
              if (selectedId === animal.id) return
              const next = new URLSearchParams(params)
              next.set('animalId', animal.id)
              next.delete('lactation')
              next.delete('lactation_offset')
              next.delete('event_offset')
              next.delete('milk_at')
              setParams(next)
            }}>
              <span className="registry-mark"><Tag size={16} aria-hidden="true" /></span>
              <span className="registry-person"><strong>{animal.name || (animal.inventoryNumber ? '№ ' + animal.inventoryNumber : 'Без клички')}</strong><span>{animal.name && animal.inventoryNumber && '№ ' + animal.inventoryNumber + ' · '}{animal.inj || 'ИНЖ не указан'}</span></span>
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
          importId={filters.import_id ?? data?.importId ?? undefined} tab={tab} eventOffset={eventOffset} onTab={changeTab} onEventOffset={changeEventOffset}
          onRegistryRefresh={() => query.refetch({ cancelRefetch: false })} />
      </> : <div className="panel empty-state passport-empty"><span className="metric-icon green"><BookOpen size={21} aria-hidden="true" /></span><h2>Выберите животное</h2></div>}</section>
    </div>
  </div>
}
