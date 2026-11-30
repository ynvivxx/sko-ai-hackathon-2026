import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { getAnimal, getAnimals, getProblemResolutionHistory, getProblems, getSourceRow, rebindEvent, resolveProblem, type AnimalListItem, type Problem } from '../lib/api'
import { animalChoiceLabel, dateLabel, NOT_SPECIFIED } from '../lib/presentation'
import { maleSexReviewTypes } from '../lib/passportSections'
import RequestFeedback from '../components/RequestFeedback'
import SourceRowPanel from '../components/SourceRowPanel'
import ManualEventDialog, { type ManualEventAction } from '../components/ManualEventDialog'
import { EventsTable } from '../components/PassportEventSection'

const ISSUE_LABELS: Record<string, string> = {
  AMBIGUOUS_REFERENCE: 'Несколько кандидатов',
  AMBIGUOUS_NAME: 'Несколько животных с этой кличкой',
  SHARED_INVENTORY_NUMBER: 'Общий инвентарный номер',
  IDENTITY_CONFLICT: 'Идентификаторы расходятся',
  INJ_INVENTORY_MISMATCH: 'ИНЖ и инвентарный номер расходятся',
  UNRESOLVED_REFERENCE: 'Животное не найдено',
  MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS: 'Требуется повторная сверка привязки',
  CONTRADICTING_REGISTRY_DATA: 'В реестре разные значения',
  INVALID_NUMBER: 'Число требует проверки',
}

const BINDING_CODES = new Set([
  'AMBIGUOUS_REFERENCE', 'AMBIGUOUS_NAME', 'SHARED_INVENTORY_NUMBER', 'IDENTITY_CONFLICT',
  'INJ_INVENTORY_MISMATCH', 'UNRESOLVED_REFERENCE', 'MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS',
])
const SHEETS = ['Реестр', 'Осеменения', 'Отёлы', 'Контрольные дойки', 'Ветжурнал', 'Ветмероприятия', 'Перемещения', 'Выбытие']
const LIMIT = 50

function issueLabel(code: string, reason?: unknown) {
  if (reason === 'INCOMPLETE_INJ_PREFIX') return 'Различается префикс ИНЖ'
  if (reason === 'NAME_ONLY' || reason === 'AMBIGUOUS_NAME') return 'В источнике только кличка'
  return ISSUE_LABELS[code] ?? 'Требуется сверка'
}

function isBoundByInj(problem: Problem) {
  return problem.code === 'SHARED_INVENTORY_NUMBER' && !!problem.animalId && !problem.resolvedAt
    && problem.source.sheet !== 'Реестр' && typeof problem.details?.inj === 'string' && !!problem.details.inj
}

function canResolve(role: string | undefined, problem: Problem) {
  return role === 'zootechnician' && BINDING_CODES.has(problem.code) && problem.source.sheet !== 'Реестр'
    && problem.source.row != null && !isBoundByInj(problem)
}

function AnimalSearch({ onSelect, selectedId }: { onSelect: (animal: AnimalListItem) => void; selectedId?: string }) {
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const animals = useQuery({
    queryKey: ['animal-search', submitted],
    queryFn: () => getAnimals({ search: submitted, limit: 10 }),
    enabled: submitted.length >= 2,
  })
  return <div className="space-y-2">
    <form className="flex gap-2" role="search" onSubmit={event => { event.preventDefault(); setSubmitted(query.trim()) }}>
      <input className="input flex-1" aria-label="Найти животное" placeholder="Инв. №, ИНЖ или кличка" value={query} onChange={event => setQuery(event.target.value)} />
      <button type="submit" className="btn-secondary">Найти</button>
    </form>
    {submitted.length === 1 && <p className="text-sm text-text-secondary">Введите хотя бы два символа.</p>}
    {animals.isLoading && <p role="status">Поиск…</p>}
    {animals.error && <RequestFeedback message="Не удалось найти животное." error={animals.error} onRetry={() => void animals.refetch()} />}
    {animals.data?.items.length === 0 && <p>Совпадений нет.</p>}
    {!!animals.data?.items.length && <ul className="max-h-48 overflow-y-auto rounded border border-border">
      {animals.data.items.map(animal => <li key={animal.id} className="border-b border-border last:border-0">
        <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-surface" aria-pressed={selectedId === animal.id} onClick={() => onSelect(animal)}>{animalChoiceLabel(animal)}</button>
      </li>)}
    </ul>}
  </div>
}

function Candidates({ ids, selectedId, onSelect }: {
  ids: string[]
  selectedId?: string
  onSelect: (id: string, label: string) => void
}) {
  const queries = useQueries({ queries: ids.map(id => ({ queryKey: ['animal', id], queryFn: () => getAnimal(id) })) })
  if (!ids.length) return null
  return <div className="space-y-2">
    <h3 className="text-sm font-semibold">Кандидаты</h3>
    {queries.map((query, index) => {
      const record = query.data
      if (!record) return <p className="text-xs text-text-secondary" key={ids[index]}>{query.error ? 'Кандидат недоступен.' : 'Загрузка кандидата…'}</p>
      const label = animalChoiceLabel({ id: record.id, ...record.identity })
      return <button type="button" key={record.id} className="btn-secondary w-full text-left" aria-pressed={selectedId === record.id} onClick={() => onSelect(record.id, label)}>{label}</button>
    })}
  </div>
}

function IssuePanel({ problem, editable, onClose, onSaved }: {
  problem: Problem
  editable: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const [target, setTarget] = useState<{ id: string; label: string } | null>(null)
  const [note, setNote] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const qc = useQueryClient()
  const sourceId = problem.source.sourceRowId
  const source = useQuery({ queryKey: ['source-row', String(sourceId)], queryFn: () => getSourceRow(String(sourceId)), enabled: sourceId != null })
  const bindingHistory = BINDING_CODES.has(problem.code) && problem.source.sheet !== 'Реестр' && problem.source.row != null
  const history = useQuery({
    queryKey: ['problem-resolution-history', problem.id],
    queryFn: () => getProblemResolutionHistory(problem.id),
    enabled: bindingHistory && historyOpen,
  })
  const mutation = useMutation({
    mutationFn: (animalId: string) => problem.eventId ? rebindEvent(problem.eventId, animalId, note) : resolveProblem(problem.id, animalId, note),
    onSuccess: async () => { await qc.invalidateQueries(); onSaved() },
  })
  const candidateIds = Array.isArray(problem.details?.candidateAnimalIds) ? problem.details.candidateAnimalIds.map(String).slice(0, 10) : []
  return <dialog ref={dialog} className="source-dialog" aria-labelledby="issue-panel-title" onClose={onClose}
    onCancel={event => { if (mutation.isPending) event.preventDefault() }}
    onClick={event => { if (event.target === event.currentTarget && !mutation.isPending) event.currentTarget.close() }}>
    <div className="source-body">
      <header className="panel-heading">
        <h2 id="issue-panel-title">{issueLabel(problem.code, problem.details?.reason)}</h2>
        <button type="button" className="btn-secondary" disabled={mutation.isPending} onClick={() => dialog.current?.close()}>Закрыть</button>
      </header>
      <div className="section-note space-y-4">
        {problem.source.sheet && <p className="text-sm">{problem.source.sheet}{problem.source.row != null && ' · строка ' + problem.source.row}</p>}
        {editable && <>
          <Candidates ids={candidateIds} selectedId={target?.id} onSelect={(id, label) => setTarget({ id, label })} />
          <AnimalSearch selectedId={target?.id} onSelect={animal => setTarget({ id: animal.id, label: animalChoiceLabel(animal) })} />
          {target && <p><strong>Выбрано:</strong> {target.label}</p>}
          <label className="block"><span className="label">Комментарий</span><input className="input" value={note} onChange={event => setNote(event.target.value)} /></label>
          {mutation.error && <RequestFeedback message="Не удалось подтвердить привязку." error={mutation.error} />}
          <button type="button" className="btn-primary" disabled={!target || mutation.isPending} onClick={() => { if (target) mutation.mutate(target.id) }}>
            {mutation.isPending ? 'Сохраняем…' : 'Подтвердить привязку'}
          </button>
        </>}
        {sourceId != null && <details className="disclosure">
          <summary>Исходная запись</summary>
          {source.isLoading && <p role="status">Загрузка записи…</p>}
          {source.error && <RequestFeedback message="Не удалось загрузить источник." error={source.error} onRetry={() => void source.refetch()} />}
          {source.data && <table className="tbl"><tbody>{Object.entries(source.data.values).map(([field, value]) => <tr key={field}>
            <th scope="row">{field}</th><td>{value == null || value === '' ? NOT_SPECIFIED : String(value)}</td>
          </tr>)}</tbody></table>}
        </details>}
        {(bindingHistory || problem.resolvedAt) && <details className="disclosure" onToggle={event => setHistoryOpen(event.currentTarget.open)}>
          <summary>{bindingHistory ? 'История привязки' : 'Решение'}</summary>
          {history.isLoading && <p role="status">Загружаем историю привязки…</p>}
          {history.error && <RequestFeedback message="Не удалось загрузить историю привязки." error={history.error} onRetry={() => void history.refetch()} />}
          {history.data?.items.length ? <ol className="space-y-2">
            {history.data.items.map(decision => <li key={decision.id} className="border-b border-border py-2 last:border-0">
              <strong>{animalChoiceLabel(decision.animal)}</strong>
              <p><time dateTime={decision.resolvedAt}>{new Date(decision.resolvedAt).toLocaleString('ru-RU')}</time> · {decision.resolvedBy}</p>
              <p>{decision.resolutionNote || 'Основание не указано'}</p>
            </li>)}
          </ol> : (!bindingHistory || history.data || history.error) && (problem.resolvedAt ? <>
            <p>{[dateLabel(problem.resolvedAt), problem.resolvedBy].filter(Boolean).join(' · ')}</p>
            <p>{problem.resolutionNote || 'Основание не указано'}</p>
          </> : history.data && <p>Решений о привязке пока нет.</p>)}
        </details>}
        <details className="disclosure"><summary>Технические подробности</summary>
          <p>{problem.message}</p><p className="mono text-xs">{problem.code}</p>
          {!!Object.keys(problem.details ?? {}).length && <pre className="text-xs overflow-x-auto">{JSON.stringify(problem.details, null, 2)}</pre>}
        </details>
      </div>
    </div>
  </dialog>
}

function SexConflictEvents({ animalId, importId, asOf }: { animalId: string; importId?: string; asOf?: string }) {
  const [sourceId, setSourceId] = useState<string | null>(null)
  const [action, setAction] = useState<ManualEventAction | null>(null)
  const query = useQuery({ queryKey: ['animal', animalId, asOf, importId], queryFn: () => getAnimal(animalId, { import_id: importId, as_of: asOf }) })
  const record = query.data
  const items = record?.events?.filter(event => maleSexReviewTypes.includes(event.type)) ?? []
  return <section className="panel">
    <div className="panel-heading"><h2>События для сверки с полом животного</h2></div>
    {query.isPending && <p className="section-note" role="status">Загрузка событий…</p>}
    {query.error && <div className="section-note"><RequestFeedback message="Не удалось загрузить события." error={query.error} onRetry={() => void query.refetch()} /></div>}
    {record && <p className="section-note">{animalChoiceLabel({ id: record.id, ...record.identity })}</p>}
    {items.length > 0 && <EventsTable items={items} milk={false} label="Записи для сверки" onSource={setSourceId} onAction={setAction} />}
    {record && !items.length && <p className="section-note">Записей для сверки нет.</p>}
    {sourceId && <SourceRowPanel sourceRowId={sourceId} onClose={() => setSourceId(null)} />}
    {action && record && <ManualEventDialog action={action} animal={{ id: record.id, ...record.identity }} onClose={() => setAction(null)} onSaved={() => setAction(null)} />}
  </section>
}

function IssuesList({ unassignedTreatments, animalId, importId, asOf }: {
  unassignedTreatments: boolean
  animalId?: string
  importId?: string
  asOf?: string
}) {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const code = params.get('code') ?? ''
  const sheet = params.get('sheet') ?? ''
  const reason = params.get('reason') ?? ''
  const rawStatus = params.get('status')
  const status: 'open' | 'resolved' | 'all' = rawStatus === 'resolved' || rawStatus === 'all' ? rawStatus : 'open'
  const rawOffset = Number(params.get('offset'))
  const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0
  const [selected, setSelected] = useState<Problem | null>(null)
  const [saved, setSaved] = useState(false)
  const filters: Parameters<typeof getProblems>[0] = {
    code: code || undefined, codes: !code ? Object.keys(ISSUE_LABELS).join(',') : undefined, sheet: sheet || undefined,
    reason: reason || undefined, status: status === 'all' ? undefined : status, import_id: importId, animal_id: animalId,
    as_of: asOf, unassigned_treatments: unassignedTreatments || undefined, limit: LIMIT, offset,
  }
  const query = useQuery({ queryKey: ['problems', filters], queryFn: () => getProblems(filters) })
  const data = query.data
  const lastOffset = data ? Math.max(0, Math.floor((data.total - 1) / LIMIT) * LIMIT) : undefined
  useEffect(() => {
    if (lastOffset === undefined || offset <= lastOffset) return
    const next = new URLSearchParams(params)
    if (lastOffset) next.set('offset', String(lastOffset))
    else next.delete('offset')
    setParams(next, { replace: true })
  }, [lastOffset, offset, params, setParams])

  function update(values: Partial<Record<'code' | 'sheet' | 'reason' | 'status' | 'offset', string>>) {
    const next = new URLSearchParams(params)
    next.delete('offset')
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value)
      else next.delete(key)
    }
    setParams(next)
  }

  function filter(kind: string, source: string, cause = '') {
    update({ code: kind, sheet: source, reason: cause })
  }
  return <>
    <div className="panel issue-filters">
      <label><span className="label">Тип</span><select className="select" value={code} onChange={event => filter(event.target.value, sheet)}>
        <option value="">Все типы</option>{Object.entries(ISSUE_LABELS).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select></label>
      <label><span className="label">Лист</span><select className="select" value={sheet} onChange={event => filter(code, event.target.value)}>
        <option value="">Все листы</option>{SHEETS.map(item => <option key={item}>{item}</option>)}
      </select></label>
      <label><span className="label">Состояние</span><select className="select" value={status} onChange={event => update({ status: event.target.value === 'open' ? '' : event.target.value })}>
        <option value="open">Требуют проверки</option><option value="resolved">Решены</option><option value="all">Все</option>
      </select></label>
      <button type="button" className="btn-secondary" onClick={() => update({ code: '', sheet: '', reason: '', status: '' })}>Сбросить отбор</button>
      {!!data?.groups?.length && <details className="disclosure issue-groups"><summary>По листам и причинам</summary>
        <div>{data.groups.map(group => <button type="button" className="btn-secondary" key={JSON.stringify([group.code, group.sheet, group.reason])}
          aria-pressed={group.code === code && group.sheet === sheet && (group.reason ?? '') === reason}
          onClick={() => filter(group.code, group.sheet ?? '', group.reason ?? '')}>
          {issueLabel(group.code, group.reason)} · {group.sheet || 'Без листа'} · {group.count.toLocaleString('ru-RU')}
        </button>)}</div>
      </details>}
      {reason && <p className="text-sm">{issueLabel(code, reason)}</p>}
    </div>
    {saved && <p className="manual-event-notice" role="status">Привязка сохранена.</p>}
    {query.isLoading && <p className="panel section-note" role="status">Загрузка замечаний…</p>}
    {query.error && <div className="panel section-note"><RequestFeedback message="Не удалось загрузить замечания." error={query.error} onRetry={() => void query.refetch()} /></div>}
    {data && <section className="panel scroll-table" aria-label="Замечания">
      <div className="panel-heading"><p>{unassignedTreatments && 'Лечений: ' + (data.relatedTreatmentCount ?? 0) + ' · '}Замечаний: {data.total.toLocaleString('ru-RU')}</p></div>
      {!data.items.length ? <p className="section-note">По выбранным условиям замечаний нет.</p> : <table className="tbl">
        <thead><tr><th scope="col">Что проверить</th><th scope="col">Лист</th><th scope="col">Состояние</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
        <tbody>{data.items.map(problem => {
          const rawRef = problem.details?.injKey ?? problem.details?.invKey ?? problem.details?.rawRef
          const bound = isBoundByInj(problem)
          const editable = canResolve(user?.role, problem)
          const link = problem.animalId && '/animals?' + new URLSearchParams({ animalId: problem.animalId, ...(importId ? { import_id: importId } : {}), ...(asOf ? { as_of: asOf } : {}) })
          return <tr key={problem.id}>
            <td><strong>{issueLabel(problem.code, problem.details?.reason)}</strong>{rawRef != null && rawRef !== '' && <small className="block text-text-secondary">{String(rawRef)}</small>}</td>
            <td>{problem.source.sheet || NOT_SPECIFIED}</td>
            <td>{bound ? <span className="badge-neutral">Связь по ИНЖ</span> : problem.resolvedAt ? <span className="badge-ok">Решено</span> : <span className="badge-warn">Открыто</span>}</td>
            <td><div className="issue-actions">
              <button type="button" className="text-action" onClick={() => { setSaved(false); setSelected(problem) }}>{editable ? (problem.resolvedAt ? 'Изменить привязку' : 'Разобрать') : 'Подробнее'}</button>
              {link && (problem.source.sheet === 'Реестр' || bound || problem.resolvedAt) && <Link className="text-action" to={link}>Паспорт</Link>}
            </div></td>
          </tr>
        })}</tbody>
      </table>}
    </section>}
    {data && offset < data.total && (offset > 0 || data.total > LIMIT) && <div className="pager">
      <span>{offset + 1}–{Math.min(offset + LIMIT, data.total)} из {data.total}</span>
      <div><button type="button" className="btn-secondary" disabled={!offset} onClick={() => update({ offset: offset > LIMIT ? String(offset - LIMIT) : '' })}>Назад</button>
        <button type="button" className="btn-secondary" disabled={offset + LIMIT >= data.total} onClick={() => update({ offset: String(offset + LIMIT) })}>Далее</button></div>
    </div>}
    {selected && <IssuePanel problem={selected} editable={canResolve(user?.role, selected)} onClose={() => setSelected(null)} onSaved={() => { setSelected(null); setSaved(true) }} />}
  </>
}

export default function IssuesPage() {
  const [params] = useSearchParams()
  const animalId = params.get('animal_id') || undefined
  const importId = params.get('import_id') || undefined
  const asOf = params.get('as_of') || undefined
  const sexReview = animalId && params.get('sex_review') === 'true'
  const unassignedTreatments = params.get('unassigned_treatments') === 'true'
  return <div className="max-w-[1360px] space-y-4">
    <header className="page-heading">
      <h1>{unassignedTreatments ? 'Непривязанные лечения' : 'Проверка данных'}</h1>
      {(unassignedTreatments || animalId) && <Link className="text-action" to="/issues">Все замечания</Link>}
    </header>
    {sexReview && <SexConflictEvents animalId={animalId} importId={importId} asOf={asOf} />}
    {!sexReview && <IssuesList key={JSON.stringify([animalId, importId, asOf, unassignedTreatments])} animalId={animalId} importId={importId} asOf={asOf} unassignedTreatments={unassignedTreatments} />}
  </div>
}
