import { useRef, useState } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { getAnimals, getAnimal, getAnimalEvents, createEvent, ApiError, NetworkError, type AnimalListItem } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import { EVENT_LABELS } from '../lib/presentation'
import EventHistory from '../components/EventHistory'
import { pendingEventOperation, acknowledgeEventOperation, type EventOperation } from '../lib/eventOperation'

type Field = { key: string; label: string; type?: string; required?: boolean; unit?: string }
const FIELDS: Record<string, Field[]> = {
  movement: [{ key: 'from_group', label: 'Из группы (если известно)' }, { key: 'to_group', label: 'В группу', required: true }, { key: 'reason', label: 'Причина' }],
  treatment: [{ key: 'diagnosis', label: 'Диагноз', required: true }, { key: 'drug', label: 'Препарат' }, { key: 'dose', label: 'Доза' }, { key: 'route', label: 'Способ введения' }, { key: 'duration_days', label: 'Курс, дней', type: 'number' }, { key: 'milk_withhold_days', label: 'Ожидание по молоку, дней', type: 'number' }],
  vet_activity: [{ key: 'activity', label: 'Мероприятие', required: true }, { key: 'drug_or_method', label: 'Препарат или метод' }, { key: 'series', label: 'Серия' }, { key: 'result', label: 'Результат' }],
  insemination: [{ key: 'bull', label: 'Код или кличка быка', required: true }, { key: 'technician', label: 'Техник' }, { key: 'semen_type', label: 'Тип семени' }],
  calving: [{ key: 'lactation_number', label: 'Номер лактации', type: 'number' }, { key: 'calf_sex', label: 'Пол телёнка' }, { key: 'calf_weight_kg', label: 'Вес телёнка, кг', type: 'number' }, { key: 'calf_inventory_number', label: 'Инвентарный номер телёнка' }, { key: 'note', label: 'Примечание' }],
  milk_test: [{ key: 'milk_kg', label: 'Молоко, кг', type: 'number', required: true }, { key: 'fat_percent', label: 'Жир, %', type: 'number' }, { key: 'protein_percent', label: 'Белок, %', type: 'number' }, { key: 'scc', label: 'Соматические клетки, тыс./мл', type: 'number' }, { key: 'dim', label: 'Дней лактации', type: 'number' }],
  exit: [{ key: 'exit_type', label: 'Вид выбытия (продажа, падеж и др.)', required: true }, { key: 'reason', label: 'Причина' }, { key: 'live_weight_kg', label: 'Живой вес, кг', type: 'number' }, { key: 'act_number', label: 'Номер акта' }],
}
const ROLE_TYPES: Record<string, string[]> = { zootechnician: ['movement','insemination','calving','milk_test','exit'], veterinarian: ['treatment','vet_activity'], operator: ['milk_test'], manager: [] }
function today() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}` }
// ---- Animal selector ----
function AnimalSelector({ onSelect, selected }: {
  onSelect: (a: AnimalListItem | null) => void
  selected: AnimalListItem | null
}) {
  const [q, setQ] = useState('')
  const [submitted, setSubmitted] = useState('')

  const { data, isLoading } = useQuery({
    queryKey: ['animal-search-ev', submitted],
    queryFn: () => getAnimals({ search: submitted, limit: 10 }),
    enabled: submitted.length >= 2,
  })

  return (
    <div className="space-y-2">
      {selected ? (
        <div className="flex items-center gap-3">
          <div className="bg-primary-bg border border-blue-200 rounded px-3 py-1.5 text-sm flex-1">
            <span className="mono font-medium">{selected.inventoryNumber}</span>
            {selected.name && <span className="ml-2 text-text-secondary">{selected.name}</span>}
            <span className="ml-2 mono text-text-muted text-xs">{selected.inj}</span>
          </div>
          <button
            className="btn-secondary text-xs"
            onClick={() => { onSelect(null); setQ(''); setSubmitted('') }}
          >
            Изменить
          </button>
        </div>
      ) : (
        <>
          <div className="flex gap-2">
            <input
              className="input flex-1"
              placeholder="Инв. №, ИНЖ, кличка"
              value={q}
              onChange={e => setQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); setSubmitted(q.trim()) } }}
            />
            <button type="button" className="btn-secondary" onClick={() => setSubmitted(q.trim())}>Найти</button>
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
                  className="px-3 py-2 cursor-pointer hover:bg-surface border-b border-border last:border-b-0 text-sm"
                  onClick={() => { onSelect(a); setQ(''); setSubmitted('') }}
                >
                  <span className="mono font-medium">{a.inventoryNumber ?? '—'}</span>
                  <span className="ml-2 text-text-muted mono text-xs">{a.inj ?? ''}</span>
                  <span className="ml-2 text-text-secondary">{a.name ?? ''}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}


export default function EventsPage() {
  const { user } = useAuth()
  const qc = useQueryClient()
  const [params, setParams] = useSearchParams()
  const animalId = params.get('animalId')
  const allowed = ROLE_TYPES[user?.role ?? ''] ?? []
  const [type, setType] = useState(allowed[0] ?? 'movement')
  const [date, setDate] = useState(today())
  const [values, setValues] = useState<Record<string, string>>({})
  const [message, setMessage] = useState('')
  const operation = useRef<EventOperation | null>(null)
  const submitting = useRef(false)
  const passportQuery = useQuery({ queryKey: ['animal', animalId], queryFn: () => getAnimal(animalId!), enabled: !!animalId })
  const passport = passportQuery.data
  const selected: AnimalListItem | null = passport ? { id: passport.id, inventoryNumber: passport.identity.inventoryNumber, inj: passport.identity.inj, name: passport.identity.name, sex: passport.identity.sex, statusCategory: passport.computedState.statusCategory as AnimalListItem['statusCategory'], status: passport.computedState.status, currentGroup: passport.computedState.currentGroup, missing: passport.completeness.missing } : null
  const history = useQuery({ queryKey: ['animal-events', animalId, 'recent'], queryFn: () => getAnimalEvents(animalId!, { limit: 50, newest_first: true }), enabled: !!animalId })
  const mutation = useMutation({
    mutationFn: () => {
      if (!animalId) throw new Error('Выберите животное')
      if (!date || date > today()) throw new Error('Укажите дату события не в будущем')
      const data: Record<string, unknown> = {}
      for (const field of FIELDS[type]) {
        const value = (values[field.key] ?? '').trim()
        if (field.required && !value) throw new Error(`Заполните поле «${field.label}»`)
        if (value) data[field.key] = field.type === 'number' ? Number(value) : value
      }
      const payload = { animalId, type, date, ...data }
      operation.current = pendingEventOperation(sessionStorage, user!.id, operation.current, payload)
      return createEvent(payload, operation.current.key)
    },
    onSuccess: async (saved) => { acknowledgeEventOperation(sessionStorage, user!.id, operation.current); operation.current = null; setMessage(`${EVENT_LABELS[saved.type]}: запись сохранена`); setValues({}); await qc.invalidateQueries() },
    onSettled: () => { submitting.current = false },
  })
  return <div className="max-w-5xl space-y-4">
    <div><h1>Добавить событие</h1><p className="text-text-secondary mt-1">Запишите то, что произошло с животным. Исправление исходных сведений доступно отдельно в паспорте.</p></div>
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
      <section className="panel p-4"><fieldset className="space-y-4" disabled={mutation.isPending}>
        <div><span className="label">Животное</span><AnimalSelector selected={selected} onSelect={animal => { setMessage(''); mutation.reset(); setValues({}); setParams(animal ? { animalId: animal.id } : {}) }} /></div>
        {passportQuery.isLoading && <p className="text-text-muted">Загрузка животного…</p>}
        {passportQuery.error && <p role="alert" className="text-err-text">Не удалось открыть животное: {passportQuery.error.message}</p>}
        {selected && <div className="text-xs text-text-secondary">Текущая группа: {selected.currentGroup || 'не указана'}. <Link className="text-primary underline" to={`/animals?animalId=${selected.id}`}>Открыть паспорт</Link></div>}
        {!allowed.length ? <p className="text-text-secondary">Ваша роль предусматривает просмотр. Для внесения события войдите под ролью ответственного специалиста.</p> : <form className="space-y-4" onSubmit={event => { event.preventDefault(); setMessage(''); if (!submitting.current) { submitting.current = true; mutation.mutate() } }}>
          <label className="block"><span className="label">Что произошло</span><select className="select" value={type} onChange={e => { setType(e.target.value); setValues({}); setMessage(''); mutation.reset() }}>{allowed.map(key => <option key={key} value={key}>{EVENT_LABELS[key]}</option>)}</select></label>
          <label className="block"><span className="label">Дата события *</span><input className="input" required type="date" value={date} max={today()} onChange={e => setDate(e.target.value)} /></label>
          {FIELDS[type].map(field => <label className="block" key={field.key}><span className="label">{field.label}{field.required ? ' *' : ''}</span><input className="input" required={field.required} type={field.type ?? 'text'} min={field.type === 'number' ? 0 : undefined} step={field.type === 'number' ? (['dim','duration_days','lactation_number'].includes(field.key) ? '1' : 'any') : undefined} value={values[field.key] ?? ''} placeholder={field.key === 'from_group' ? selected?.currentGroup ?? '' : ''} onChange={e => setValues(v => ({ ...v, [field.key]: e.target.value }))} /></label>)}
          {mutation.error && <p role="alert" className="text-err-text bg-err-bg border border-err-border rounded p-3">{mutation.error.message}{(mutation.error instanceof NetworkError || (mutation.error instanceof ApiError && mutation.error.status >= 500)) && <span className="block mt-2">Результат отправки не подтверждён. Повторите отправку без изменения полей — второе событие не создастся.</span>}</p>}
          {message && <p role="status" className="text-ok-text bg-ok-bg border border-ok-border rounded p-3">{message}</p>}
          <button className="btn-primary" disabled={!selected || mutation.isPending}>{mutation.isPending ? 'Сохранение…' : 'Сохранить событие'}</button>
        </form>}</fieldset>
      </section>
      <section className="panel overflow-hidden"><h2 className="font-semibold p-4 border-b border-border">История выбранного животного</h2>{!animalId && <p className="p-4 text-text-muted">Выберите животное, чтобы увидеть его записи.</p>}{history.isLoading && <p className="p-4 text-text-muted">Загрузка…</p>}{history.error && <div className="p-4"><p className="text-err-text">Не удалось получить историю</p><button className="btn-secondary mt-2" onClick={() => history.refetch()}>Повторить</button></div>}{history.data && <><EventHistory events={history.data.items} /><p className="p-3 text-xs text-text-muted border-t border-border">Показано {history.data.items.length} из {history.data.total}. Полная история доступна в паспорте.</p></>}</section>
    </div>
  </div>
}
