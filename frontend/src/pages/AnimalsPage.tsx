import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { getAnimals, getAnimal, getAnimalEvents, getSourceRow, type AnimalPassport, type SourceRow } from '../lib/api'
import { dateLabel, FIELD_LABELS } from '../lib/presentation'
import { useAuth } from '../contexts/AuthContext'
import EventHistory from '../components/EventHistory'
import PassportEditor from '../components/PassportEditor'
import clsx from 'clsx'

function Status({ category }: { category: string }) {
  return <span className={category === 'active' ? 'badge-ok' : 'badge-neutral'}>{category === 'active' ? 'В стаде' : category === 'exited' ? 'Выбыло из стада' : 'Состояние не определено'}</span>
}
// ---- Source row slide-in ----
function SourceRowPanel({ sourceRowId, onClose }: { sourceRowId: string; onClose: () => void }) {
  const { data, isLoading, error } = useQuery<SourceRow>({
    queryKey: ['source-row', sourceRowId],
    queryFn: () => getSourceRow(sourceRowId),
  })

  return (
    <div className="fixed inset-0 z-50 flex justify-end" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="bg-white border-l border-border w-full max-w-md overflow-y-auto flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <span className="text-[15px] font-semibold">Исходная запись</span>
          <button className="btn-secondary text-xs" onClick={onClose}>Закрыть</button>
        </div>
        <div className="p-4 flex-1">
          {isLoading && <div className="text-text-muted text-sm">Загрузка…</div>}
          {error && <div className="text-err-text text-sm">Ошибка загрузки</div>}
          {data && (
            <div className="space-y-3">
              <div className="text-xs text-text-muted mono">Лист: {data.sheet} · Строка: {data.physicalRow}</div>
              <div className="border border-border rounded overflow-hidden">
                <table className="tbl">
                  <tbody>
                    {Object.entries(data.values).map(([k, v]) => (
                      <tr key={k}>
                        <td className="text-xs text-text-secondary font-medium w-1/2">{k}</td>
                        <td className="mono text-xs">{v === null ? <span className="text-text-muted">Не указано</span> : (v === '' ? 'Не указано' : String(v))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}


function PassportPanel({ animalId, asOf, importId }: { animalId: string; asOf?: string; importId?: string }) {
  const { user } = useAuth()
  const canEdit = user?.role === 'zootechnician'
  const [editing, setEditing] = useState(false)
  const [sourceRowId, setSourceRowId] = useState<string | null>(null)
  const [offset, setOffset] = useState(0)
  const [type, setType] = useState('')
  const passportQuery = useQuery<AnimalPassport>({ queryKey: ['animal', animalId, asOf, importId], queryFn: () => getAnimal(animalId, {as_of:asOf, import_id:importId}) })
  const eventsQuery = useQuery({ queryKey: ['animal-events', animalId, type, offset, importId], queryFn: () => getAnimalEvents(animalId, { newest_first: true, import_id:importId, limit: 30, offset, event_type: type || undefined }) })
  if (passportQuery.isLoading) return <p className="p-4 text-text-muted">Загрузка паспорта…</p>
  if (passportQuery.error) return <div className="panel p-4"><p role="alert" className="text-err-text">Не удалось получить паспорт: {passportQuery.error.message}</p><button className="btn-secondary mt-3" onClick={() => passportQuery.refetch()}>Повторить</button></div>
  const passport = passportQuery.data
  if (!passport) return null
  const identity = passport.identity
  const state = passport.computedState
  const missing = passport.completeness.missing
  const corrections = identity.corrections ?? []
  const eventUrl = `/events?animalId=${encodeURIComponent(animalId)}`
  return <div className="space-y-4 pb-4">
    <section className="panel p-4">
      <div className="flex flex-wrap justify-between items-start gap-3">
        <div><div className="text-xs text-text-secondary mb-1">Цифровой паспорт</div><h1>{identity.name || 'Животное без клички'} <span className="mono text-text-secondary">№ {identity.inventoryNumber || 'не указан'}</span></h1><p className="mono text-xs text-text-muted mt-1">ИНЖ {identity.inj || 'не указан'}</p></div>
        <Status category={state.statusCategory} />
      </div>
      <div className="mt-4 border-t border-border pt-3 flex flex-wrap items-center justify-between gap-3">
        <div><div className="text-xs text-text-secondary">Текущая группа</div><div className="font-medium mt-1">{state.currentGroup || 'Не указана'}</div></div>
        <div className="flex flex-wrap gap-2">{canEdit && <button className="btn-secondary" onClick={() => setEditing(!editing)}>Исправить сведения</button>}<Link className="btn-primary" to={eventUrl}>Добавить событие</Link></div>
      </div>
      {state.exitDetails && <div className="mt-3 text-sm text-text-secondary">Выбытие: {dateLabel(state.exitDetails.date)}{state.exitDetails.exitType && ` · ${state.exitDetails.exitType}`}{state.exitDetails.reason && ` · ${state.exitDetails.reason}`}</div>}
      <p className="text-xs text-text-muted mt-3">Состояние на {dateLabel(state.asOfDate)}.</p>
    </section>
    {editing && <PassportEditor passport={passport} onClose={() => setEditing(false)} />}
    <section className="panel p-4">
      <h2 className="font-semibold mb-3">Сведения о животном</h2>
      <dl className="grid grid-cols-1 xl:grid-cols-2 gap-x-6 gap-y-3">{[
        ['Пол', identity.sex], ['Порода', identity.breed], ['Дата рождения', identity.birthDate ? dateLabel(identity.birthDate) : null],
        ['Мать', identity.mother], ['Отец', identity.father],
      ].map(([label, value]) => <div key={label}><dt className="text-xs text-text-secondary">{label}</dt><dd className={clsx('mt-0.5 break-words', !value && 'text-text-muted')}>{value || 'Не указано'}</dd></div>)}</dl>
      {missing.length > 0 && <div className="mt-4 rounded border border-warn-border bg-warn-bg p-3"><div className="font-medium text-warn-text">Есть пропуски в исходных сведениях</div><p className="text-sm mt-1">В реестре не указаны: {missing.map(code => FIELD_LABELS[code] ?? code).join(', ')}.</p>{canEdit && <button className="text-primary underline mt-2 text-sm" onClick={() => setEditing(true)}>Дополнить известные сведения</button>}</div>}
      {identity.conflicts && Object.keys(identity.conflicts).length > 0 && <div className="mt-3 border border-err-border bg-err-bg rounded p-3"><strong className="text-err-text">В источниках есть противоречия</strong>{Object.entries(identity.conflicts).map(([key, values]) => <p key={key} className="mt-1">{FIELD_LABELS[key] ?? key}: {values.map(String).join(' / ')}</p>)}</div>}
      {!!state.contradictions?.length && <div className="mt-3 text-warn-text text-sm">{state.contradictions.map((item, index) => <p key={index}>{item}</p>)}</div>}
      {passport.problems.filter(problem => problem.code === 'INVALID_NUMBER').length > 0 && <div className="mt-3 border border-warn-border bg-warn-bg rounded p-3"><h3 className="font-medium text-warn-text">Проверьте числовые показатели в истории</h3>{passport.problems.filter(problem => problem.code === 'INVALID_NUMBER').map(problem => <div className="mt-2 text-sm" key={problem.id}><p>{problem.message}</p>{problem.source?.sourceRowId && <button className="text-primary underline text-xs mt-1" onClick={() => setSourceRowId(String(problem.source.sourceRowId))}>Открыть исходную строку</button>}</div>)}</div>}
      {!!corrections.length && <details className="mt-3 text-xs text-text-secondary"><summary className="cursor-pointer">Исправления сотрудников ({corrections.length})</summary>{corrections.map(item => <p className="mt-2" key={item.field}>{FIELD_LABELS[item.field] ?? item.field}: {item.value || 'не указано'} · {item.updated_by} · {dateLabel(item.updated_at)}. Основание: {item.note}</p>)}</details>}
    </section>
    <section className="panel overflow-hidden">
      <div className="p-4 border-b border-border flex flex-wrap justify-between items-center gap-2"><h2 className="font-semibold">История животного <span className="text-text-muted font-normal">({eventsQuery.data?.total ?? '…'})</span></h2><select aria-label="Тип событий" className="select w-auto" value={type} onChange={e => { setType(e.target.value); setOffset(0) }}><option value="">Все события</option><option value="movement">Перемещения</option><option value="treatment">Лечение</option><option value="vet_activity">Ветмероприятия</option><option value="insemination">Осеменения</option><option value="calving">Отёлы</option><option value="milk_test">Контрольные дойки</option><option value="exit">Выбытия</option></select></div>
      {eventsQuery.isLoading && <p className="p-4 text-text-muted">Загрузка истории…</p>}
      {eventsQuery.error && <div className="p-4"><p className="text-err-text">История не загрузилась</p><button className="btn-secondary mt-2" onClick={() => eventsQuery.refetch()}>Повторить</button></div>}
      {eventsQuery.data && <><EventHistory events={eventsQuery.data.items} onSource={setSourceRowId} /><div className="border-t border-border p-3 flex justify-between items-center text-xs text-text-muted"><span>Показано {eventsQuery.data.total ? offset + 1 : 0}–{Math.min(offset + 30, eventsQuery.data.total)} из {eventsQuery.data.total}</span><div className="flex gap-2"><button className="btn-secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 30))}>Назад</button><button className="btn-secondary" disabled={offset + 30 >= eventsQuery.data.total} onClick={() => setOffset(offset + 30)}>Далее</button></div></div></>}
    </section>
    {sourceRowId && <SourceRowPanel sourceRowId={sourceRowId} onClose={() => setSourceRowId(null)} />}
  </div>
}

export default function AnimalsPage() {
  const [params, setParams] = useSearchParams()
  const search = params.get('search') ?? ''
  const selectedId = params.get('animalId')
  const offset = Math.max(0, Number(params.get('offset')) || 0)
  const [input, setInput] = useState(search)
  const filters = {
    as_of: params.get('as_of') || undefined, import_id: params.get('import_id') || undefined,
    status: params.get('status') || undefined, group: params.get('group') ?? undefined,
    incomplete: params.has('incomplete') ? params.get('incomplete') === 'true' : undefined,
    needs_review: params.has('needs_review') ? params.get('needs_review') === 'true' : undefined,
    without_history: params.has('without_history') ? params.get('without_history') === 'true' : undefined,
  }
  const filterNames = [filters.status && ({active:'В стаде',exited:'Выбыло',unknown:'Статус не определён'}[filters.status] ?? filters.status), filters.group && `Группа: ${filters.group}`, filters.incomplete && 'Неполные реквизиты', filters.needs_review && 'Открытые замечания', filters.without_history && 'Без подтверждённой истории'].filter(Boolean)
  const query = useQuery({ queryKey: ['animals', search, offset, filters], queryFn: () => getAnimals({ ...filters, search, limit: 30, offset }) })
  const data = query.data
  return <div className="flex flex-col lg:flex-row gap-4 min-h-full">
    <section className="lg:w-72 xl:w-80 lg:shrink-0 min-w-0 space-y-3">
      <div><h1>Животные</h1><p className="text-xs text-text-secondary mt-1">Поиск по номеру, ИНЖ или кличке</p></div>
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); const next = new URLSearchParams(params); next.delete('offset'); next.delete('animalId'); if (input.trim()) next.set('search', input.trim()); else next.delete('search'); setParams(next) }}><input aria-label="Номер, ИНЖ или кличка" className="input min-w-0" placeholder="Например, 1001" value={input} onChange={e => setInput(e.target.value)} /><button className="btn-primary">Найти</button></form>
      {(filterNames.length > 0 || filters.as_of) && <div className="panel p-3 text-xs text-text-secondary space-y-2"><p>Срез: {filters.as_of ? dateLabel(filters.as_of) : dateLabel(data?.asOfDate ?? '')} · UTC+5</p>{filterNames.length > 0 && <p>{filterNames.join(' · ')}</p>}<button className="text-primary underline" onClick={() => { const next = new URLSearchParams(); if (filters.as_of) next.set('as_of', filters.as_of); if (filters.import_id) next.set('import_id', filters.import_id); setInput(''); setParams(next) }}>Сбросить фильтры</button></div>}
      {search && <div className="flex justify-between text-xs text-text-secondary"><span>Результаты: «{search}»</span><button className="text-primary" onClick={() => { setInput(''); const next = new URLSearchParams(params); next.delete('search'); next.delete('offset'); next.delete('animalId'); setParams(next) }}>Сбросить</button></div>}
      <div className="panel overflow-hidden">
        {query.isLoading && <p className="p-3 text-text-muted">Поиск…</p>}
        {query.error && <div className="p-3"><p className="text-err-text">Не удалось загрузить список</p><button className="btn-secondary mt-2" onClick={() => query.refetch()}>Повторить</button></div>}
        {data?.items.length === 0 && <p className="p-3 text-text-muted">Совпадений нет. Проверьте номер или ИНЖ.</p>}
        {data?.items.map(animal => <button key={animal.id} className={clsx('w-full text-left p-3 border-b border-border last:border-0 hover:bg-surface focus-visible:outline-primary', selectedId === animal.id && 'bg-primary-bg')} onClick={() => { const next = new URLSearchParams(params); next.set('animalId', animal.id); setParams(next) }}>
          <div className="flex justify-between gap-2 items-start"><span className="font-semibold">№ <span className="mono">{animal.inventoryNumber ?? 'не указан'}</span></span><Status category={animal.statusCategory} /></div>
          <p className="mt-1">{animal.name || 'Без клички'}</p><p className="mono text-xs text-text-secondary mt-1">ИНЖ {animal.inj || 'не указан'}</p>
          {search && animal.inventoryNumber !== search && <p className="text-xs text-text-muted mt-1">Совпадение по {animal.inj?.includes(search) ? 'ИНЖ' : animal.name?.toLowerCase().includes(search.toLowerCase()) ? 'кличке' : 'идентификатору'}</p>}
          {animal.missing.length > 0 && <p className="text-xs text-warn-text mt-2">Неполный паспорт · полей: {animal.missing.length}</p>}
        </button>)}
      </div>
      {data && <div className="flex justify-between items-center text-xs text-text-secondary"><span>{data.total} результатов</span><div className="flex gap-2"><button aria-label="Предыдущая страница" className="btn-secondary" disabled={!offset} onClick={() => { const next = new URLSearchParams(params); next.set('offset', String(Math.max(0, offset - 30))); setParams(next) }}>←</button><button aria-label="Следующая страница" className="btn-secondary" disabled={offset + 30 >= data.total} onClick={() => { const next = new URLSearchParams(params); next.set('offset', String(offset + 30)); setParams(next) }}>→</button></div></div>}
    </section>
    <section className="flex-1 min-w-0">{selectedId ? <PassportPanel key={`${selectedId}-${filters.as_of}-${filters.import_id}`} animalId={selectedId} asOf={filters.as_of ?? data?.asOfDate} importId={filters.import_id ?? data?.importId ?? undefined} /> : <div className="panel p-8 text-text-secondary"><h2 className="font-semibold text-text-primary mb-2">Откройте паспорт животного</h2><p>Найдите животное и выберите его в списке. Здесь появятся происхождение, текущее состояние и история.</p></div>}</section>
  </div>
}
