import { useState } from 'react'
import { useQuery, useQueries, useQueryClient, useMutation } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import {
  getProblems, resolveProblem, rebindEvent,
  getAnimals, getAnimal, getSourceRow,
  type Problem, type AnimalListItem, type SourceRow,
  ApiError
} from '../lib/api'
import clsx from 'clsx'
import DataNotice from '../components/DataNotice'
import { problemGuidance } from '../lib/dataGuidance'
import { useAuth } from '../contexts/AuthContext'

const ISSUE_CODES = [
  'AMBIGUOUS_REFERENCE',
  'SHARED_INVENTORY_NUMBER',
  'IDENTITY_CONFLICT',
  'INJ_INVENTORY_MISMATCH',
  'UNRESOLVED_REFERENCE',
  'MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS',
  'INVALID_NUMBER',
]

const CODE_LABEL: Record<string, string> = {
  AMBIGUOUS_REFERENCE: 'Неоднозначная ссылка',
  SHARED_INVENTORY_NUMBER: 'Общий инв. №',
  IDENTITY_CONFLICT: 'Конфликт идентификации',
  INJ_INVENTORY_MISMATCH: 'ИНЖ не подтверждён',
  UNRESOLVED_REFERENCE: 'Нет совпадения',
  MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS: 'Неоднозначный перенос решения',
  INVALID_NUMBER: 'Проверить число',
}

function codeBadge(code: string) {
  const label = CODE_LABEL[code] ?? code
  if (code === 'IDENTITY_CONFLICT' || code === 'INJ_INVENTORY_MISMATCH') {
    return <span className="badge-err">{label}</span>
  }
  if (code === 'MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS' || code === 'AMBIGUOUS_REFERENCE') {
    return <span className="badge-warn">{label}</span>
  }
  return <span className="badge-neutral">{label}</span>
}

function explanation(p: Problem) {
  const reason = p.details?.reason
  if (reason === 'INCOMPLETE_INJ_PREFIX') return 'Префиксы ИНЖ различаются (T / KZT). Есть кандидат; подтвердите по источнику.'
  if (reason === 'NAME_ONLY' || reason === 'AMBIGUOUS_NAME' || p.details?.method === 'name') return 'Только кличка. Кандидаты показаны для проверки, связь не назначена.'
  return p.message.replace(/^Строка\s+\d+:\s*/i, '')
}

// ---- Animal search component ----
function AnimalSearch({ onSelect, selectedId }: { onSelect: (a: AnimalListItem) => void; selectedId: string | null }) {
  const [q, setQ] = useState('')
  const [submitted, setSubmitted] = useState('')

  const { data, isLoading } = useQuery({
    queryKey: ['animal-search', submitted],
    queryFn: () => getAnimals({ search: submitted, limit: 10 }),
    enabled: submitted.length >= 2,
  })

  return (
    <div className="space-y-2">
      <label className="label">Найти животное</label>
      <div className="flex gap-2">
        <input
          className="input flex-1"
          placeholder="Инв. №, ИНЖ, кличка"
          value={q}
          onChange={e => setQ(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') setSubmitted(q) }}
        />
        <button className="btn-secondary" onClick={() => setSubmitted(q)}>Найти</button>
      </div>
      {isLoading && <div className="text-text-muted text-xs">Поиск…</div>}
      {data?.items && data.items.length === 0 && submitted && (
        <div className="text-text-muted text-xs">Не найдено</div>
      )}
      {data?.items && data.items.length > 0 && (
        <div className="border border-border rounded overflow-hidden max-h-48 overflow-y-auto">
          {data.items.map((a: AnimalListItem) => (
            <div
              key={a.id}
              className={clsx(
                'px-3 py-2 cursor-pointer hover:bg-surface border-b border-border last:border-b-0 text-sm',
                selectedId === a.id && 'bg-primary-bg',
              )}
              onClick={() => onSelect(a)}
            >
              <span className="mono font-medium">{a.inventoryNumber ?? '—'}</span>
              <span className="ml-2 text-text-muted mono text-xs">{a.inj ?? ''}</span>
              <span className="ml-2 text-text-secondary">{a.name ?? ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---- Resolution slide-in ----
function Candidates({ ids, selectedId, onSelect }: { ids: string[]; selectedId: string | null; onSelect: (animal: AnimalListItem) => void }) {
  const queries = useQueries({ queries: ids.map(id => ({ queryKey: ['animal', id], queryFn: () => getAnimal(id) })) })
  if (!ids.length) return null
  return <div className="space-y-2"><div className="label">Возможные животные — выберите после сверки</div>{queries.map((query, index) => {
    const p = query.data
    if (!p) return <p className="text-xs text-text-muted" key={ids[index]}>{query.error ? 'Кандидат недоступен. Используйте поиск ниже.' : 'Загрузка кандидата…'}</p>
    return <button key={p.id} className={clsx('w-full text-left border rounded p-3', selectedId === p.id ? 'border-primary bg-primary-bg' : 'border-border')} onClick={() => onSelect({ id: p.id, inventoryNumber: p.identity.inventoryNumber, inj: p.identity.inj, name: p.identity.name, sex: p.identity.sex, statusCategory: p.computedState.statusCategory as AnimalListItem['statusCategory'], status: p.computedState.status, currentGroup: p.computedState.currentGroup, missing: p.completeness.missing })}><span className="font-medium">№ {p.identity.inventoryNumber ?? 'не указан'} · {p.identity.name ?? 'без клички'}</span><span className="block mono text-xs mt-1">ИНЖ {p.identity.inj ?? 'не указан'}</span></button>
  })}</div>
}

function ResolvePanel({ problem, onClose, onDone }: {
  problem: Problem
  onClose: () => void
  onDone: () => void
}) {
  const [selected, setSelected] = useState<AnimalListItem | null>(null)
  const [note, setNote] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const qc = useQueryClient()

  // Source row
  const { data: srcRow } = useQuery<SourceRow>({
    queryKey: ['source-row', problem.sourceRowId],
    queryFn: () => getSourceRow(problem.sourceRowId!),
    enabled: !!problem.sourceRowId,
  })

  const mutation = useMutation({
    mutationFn: async () => {
      if (!selected) throw new Error('Выберите животное')
      if (problem.eventId) {
        await rebindEvent(problem.eventId, selected.id, note)
      } else {
        await resolveProblem(problem.id, selected.id, note)
      }
    },
    onSuccess: () => {
      qc.invalidateQueries()
      onDone()
    },
    onError: (e: unknown) => {
      if (e instanceof ApiError) {
        if (e.status === 403) setErr('Подтвердить привязку может зоотехник. Передайте ему исходную строку и описание проблемы.')
        else setErr(e.message)
      } else setErr('Ошибка при сохранении')
    },
  })

  return (
    <div className="fixed inset-0 z-50 flex justify-end" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="bg-white border-l border-border w-full max-w-[480px] overflow-y-auto flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <span className="text-[15px] font-semibold">Проверка исходной записи</span>
          <button className="btn-secondary text-xs" onClick={onClose}>Закрыть</button>
        </div>

        <div className="p-4 space-y-5 flex-1">
          {/* Problem info */}
          <div>
            <div className="label">Проблема</div>
            <div className="text-sm">{explanation(problem)}</div>
            <div className="mt-1 flex gap-2 flex-wrap">
              {codeBadge(problem.code)}
              {problem.sourceSheet && (
                <span className="badge-neutral mono text-xs">{problem.sourceSheet} · стр. {problem.sourceRow}</span>
              )}
            </div>
          </div>

          <DataNotice guidance={problemGuidance(problem.code)} />

          {/* Source row values */}
          {srcRow && (
            <div>
              <div className="label">Исходная запись</div>
              <div className="border border-border rounded overflow-hidden max-h-48 overflow-y-auto">
                <table className="tbl">
                  <tbody>
                    {Object.entries(srcRow.values).slice(0, 20).map(([k, v]) => (
                      <tr key={k}>
                        <td className="text-xs text-text-secondary font-medium w-1/2">{k}</td>
                        <td className="mono text-xs">{v === null ? <span className="text-text-muted">Не указано</span> : String(v)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Details from problem */}
          {problem.details && Object.keys(problem.details).length > 0 && (
            <details>
              <summary className="text-xs text-text-secondary cursor-pointer">Технические сведения проверки</summary>
              <pre className="text-xs bg-surface p-2 rounded mono overflow-x-auto">{JSON.stringify(problem.details, null, 2)}</pre>
            </details>
          )}

          {/* Animal search */}
          {problem.code !== 'INVALID_NUMBER' && <><Candidates ids={Array.isArray(problem.details?.candidateAnimalIds) ? problem.details.candidateAnimalIds.map(String).slice(0, 10) : []} selectedId={selected?.id ?? null} onSelect={setSelected} />
          <AnimalSearch onSelect={setSelected} selectedId={selected?.id ?? null} /></>}
          {problem.code === 'INVALID_NUMBER' && <p className="text-sm text-text-secondary">Проверьте значение в исходном файле и загрузите исправленную версию. Перепривязка животного не исправляет число.</p>}

          {selected && (
            <div className="text-xs bg-primary-bg border border-blue-200 rounded px-2 py-1.5">
              Выбрано: <span className="mono font-medium">{selected.inventoryNumber}</span> {selected.name ?? ''} · <span className="mono">{selected.inj}</span>
            </div>
          )}

          {/* Note */}
          <div>
            <label className="label">Комментарий (необязательно)</label>
            <input
              className="input"
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="Пояснение к привязке"
            />
          </div>

          {err && (
            <div className="text-xs text-err-text bg-err-bg border border-err-border rounded px-2 py-1.5">{err}</div>
          )}
        </div>

        {problem.code !== 'INVALID_NUMBER' && <div className="p-4 border-t border-border">
          <button
            className="btn-primary w-full justify-center"
            disabled={!selected || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'Сохранение…' : 'Подтвердить привязку'}
          </button>
          {mutation.isSuccess && (
            <div className="mt-2 text-xs text-ok-text bg-ok-bg border border-ok-border rounded px-2 py-1 text-center">
              Привязка сохранена
            </div>
          )}
        </div>}
      </div>
    </div>
  )
}

// ---- Main page ----
export default function IssuesPage() {
  const { user } = useAuth()
  const [params] = useSearchParams()
  const unassignedTreatments = params.get('unassigned_treatments') === 'true'
  const importId = params.get('import_id') || undefined
  const asOf = params.get('as_of') || undefined
  const [codeFilter, setCodeFilter] = useState(params.get('code') ?? '')
  const [sheetFilter, setSheetFilter] = useState(params.get('sheet') ?? '')
  const [reasonFilter, setReasonFilter] = useState(params.get('reason') ?? '')
  const [statusFilter, setStatusFilter] = useState<'open' | 'resolved' | ''>('open')
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<Problem | null>(null)
  const LIMIT = 50

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['problems', codeFilter, sheetFilter, statusFilter, reasonFilter, offset, importId, asOf, unassignedTreatments],
    queryFn: () => getProblems({
      code: codeFilter || undefined,
      codes: codeFilter ? undefined : ISSUE_CODES.join(','),
      sheet: sheetFilter || undefined,
      reason: reasonFilter || undefined,
      status: statusFilter || undefined,
      limit: LIMIT,
      offset,
      import_id: importId,
      as_of: asOf,
      unassigned_treatments: unassignedTreatments || undefined,
    }),
  })

  // Filter to only show issue codes
  const rawItems: Problem[] = data?.items ?? []
  const items = codeFilter
    ? rawItems
    : rawItems.filter(p => ISSUE_CODES.includes(p.code))

  const total = data?.total ?? 0

  return (
    <div className="max-w-[1360px] space-y-4">
      {unassignedTreatments && <div className="panel p-3"><h2>Сверка непривязанных лечений</h2><p>Показаны замечания только к активным лечениям без подтверждённого животного на выбранную дату. Замечаний у одной записи может быть несколько.</p>{data && <p>Записей лечения: {data.relatedTreatmentCount ?? 0} · замечаний по выбранным фильтрам: {data.total}</p>}<Link to="/issues" className="text-action">Все вопросы к данным</Link></div>}
      <div className="panel p-4 space-y-2">
        <h1 className="text-[18px] font-semibold">Проверка данных</h1>
        <p className="text-sm text-text-secondary">Здесь отдельно показаны связи, требующие подтверждения, и предупреждения о значениях. Исходные строки сохранены. Несколько записей могут относиться к одному номеру животного.</p>
        <p className="text-xs text-text-muted">Количество предупреждений не равно числу животных. Привязка к животному не подтверждает правильность остальных данных.</p>
      </div>
      {!!data?.groups?.length && <div className="panel p-3"><div className="label mb-2">По источникам и причинам · нажмите для отбора записей</div><div className="grid grid-cols-1 lg:grid-cols-3 gap-2">{data.groups.map(g => <button key={`${g.code}-${g.sheet}-${g.reason}`} className={clsx('border rounded p-2 text-left text-xs', sheetFilter === g.sheet && codeFilter === g.code && reasonFilter === (g.reason ?? '') ? 'border-primary bg-primary-bg' : 'border-border')} onClick={() => { setCodeFilter(g.code); setSheetFilter(g.sheet ?? ''); setReasonFilter(g.reason ?? ''); setOffset(0) }}><span className="font-medium">{g.reason === 'INCOMPLETE_INJ_PREFIX' ? 'Различается префикс ИНЖ' : g.reason === 'AMBIGUOUS_NAME' || g.reason === 'NAME_ONLY' ? 'Только кличка — проверить кандидатов' : CODE_LABEL[g.code] ?? g.code} · {g.count.toLocaleString('ru-RU')}</span><span className="block text-text-secondary mt-1">{g.sheet ?? 'Без листа'}{g.referenceCount > 0 ? ` · ${g.referenceCount} разных ссылок` : ''}</span></button>)}</div></div>}
      {/* Filter */}
      <div className="panel p-3 flex gap-3 items-end flex-wrap">
        <div>
          <label className="label">Тип проблемы</label>
          <select
            className="select w-64 max-w-full"
            value={codeFilter}
            onChange={e => { setCodeFilter(e.target.value); setReasonFilter(''); setOffset(0) }}
          >
            <option value="">Все типы</option>
            {ISSUE_CODES.map(c => (
              <option key={c} value={c}>{CODE_LABEL[c]}</option>
            ))}
          </select>
        </div>
        <div><label className="label">Лист</label><select className="select" value={sheetFilter} onChange={e => { setSheetFilter(e.target.value); setReasonFilter(''); setOffset(0) }}><option value="">Все листы</option>{['Реестр', 'Осеменения', 'Отёлы', 'Контрольные дойки', 'Ветжурнал', 'Ветмероприятия', 'Перемещения', 'Выбытие'].map(s => <option key={s}>{s}</option>)}</select></div>
        <div><label className="label">Состояние проверки</label><select className="select" value={statusFilter} onChange={e => { setStatusFilter(e.target.value as typeof statusFilter); setOffset(0) }}><option value="open">Требуют проверки</option><option value="resolved">Решены</option><option value="">Все</option></select></div>
        <button className="btn-secondary" onClick={() => { setCodeFilter(''); setSheetFilter(''); setReasonFilter(''); setOffset(0) }}>Сбросить отбор</button>
        <button className="btn-secondary" onClick={() => refetch()}>Обновить</button>
      </div>

      {/* Table */}
      <div className="panel scroll-table">
        {isLoading && <div className="p-4 text-text-muted text-sm">Загрузка…</div>}
        {error && (
          <div className="p-4 space-y-2">
            <div className="text-err-text text-sm">Ошибка загрузки</div>
            <button className="btn-secondary text-xs" onClick={() => refetch()}>Повторить</button>
          </div>
        )}
        {!isLoading && !error && items.length === 0 && (
          <div className="p-4 text-text-muted text-sm">Конфликтов не найдено</div>
        )}
        {items.length > 0 && (
          <table className="tbl">
            <thead>
              <tr>
                <th>Код</th>
                <th>Сообщение</th>
                <th>Лист</th>
                <th>Строка</th>
                <th>Статус</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {items.map(p => (
                <tr key={p.id} className={selected?.id === p.id ? 'selected' : ''}>
                  <td>{codeBadge(p.code)}</td>
                  <td className="max-w-[430px] text-sm"><div>{explanation(p)}</div>{!!(p.details?.rawRef ?? p.details?.injKey) && <div className="mono text-xs text-text-muted mt-1">В источнике: {String(p.details?.injKey ?? p.details?.rawRef)}</div>}</td>
                  <td className="mono text-xs">{p.sourceSheet ?? '—'}</td>
                  <td className="mono text-xs">{p.sourceRow ?? '—'}</td>
                  <td>
                    {p.code === 'SHARED_INVENTORY_NUMBER' && p.animalId && p.sourceSheet !== 'Реестр'
                      ? <span className="badge-neutral">Связь определена по ИНЖ</span>
                      : p.resolvedAt
                      ? <span className="badge-ok">Решено</span>
                      : <span className="badge-warn">Открыто</span>
                    }
                  </td>
                  <td>
                    {(p.sourceSheet === 'Реестр' || p.code === 'SHARED_INVENTORY_NUMBER') && p.animalId ? <Link className="btn-secondary text-xs" to={`/animals?animalId=${p.animalId}`}>Открыть паспорт</Link> : <button
                      className="btn-secondary text-xs py-0 h-7"
                      disabled={(user?.role !== 'zootechnician' && p.code !== 'INVALID_NUMBER') || p.sourceSheet === 'Реестр'}
                      title={p.sourceSheet === 'Реестр' ? 'Это проблема реестра. Проверьте сведения в паспорте; привязка события её не исправляет.' : undefined}
                      onClick={() => setSelected(p)}
                    >
                      {p.sourceSheet === 'Реестр' ? 'Проверить реестр' : p.code === 'INVALID_NUMBER' ? 'Источник' : 'Разобрать'}
                    </button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Pagination */}
      <div className="flex items-center justify-between text-xs text-text-muted">
        <span>
          {total > 0 ? `${offset + 1}–${Math.min(offset + LIMIT, total)} из ${total}` : ''}
          {!codeFilter && ' (только проблемные коды)'}
        </span>
        <div className="flex gap-1">
          <button className="btn-secondary text-xs py-0 h-7" onClick={() => setOffset(o => Math.max(0, o - LIMIT))} disabled={offset === 0}>←</button>
          <button className="btn-secondary text-xs py-0 h-7" onClick={() => setOffset(o => o + LIMIT)} disabled={offset + LIMIT >= total}>→</button>
        </div>
      </div>

      {selected && (
        <ResolvePanel
          problem={selected}
          onClose={() => setSelected(null)}
          onDone={() => setSelected(null)}
        />
      )}
    </div>
  )
}
