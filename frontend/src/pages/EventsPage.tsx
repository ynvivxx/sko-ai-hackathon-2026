import DateInput from '../components/DateInput'
import { useRef, useState } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { eventTypesForRole, eventTypesForAnimal, sexCategory } from '../lib/roles'
import { getAnimal, getAnimalEvents, createEvent, ApiError, NetworkError, type AnimalListItem } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import { EVENT_LABELS } from '../lib/presentation'
import EventHistory from '../components/EventHistory'
import AnimalSelector from '../components/AnimalSelector'
import { EVENT_FIELDS, eventFieldStep } from '../lib/eventFields'
import { pendingEventOperation, acknowledgeEventOperation, type EventOperation } from '../lib/eventOperation'
import MilkWithdrawalFields from '../components/MilkWithdrawalFields'
import { readMilkFacts } from '../lib/milkRestrictions'
import RequestFeedback from '../components/RequestFeedback'
import SourceRowPanel from '../components/SourceRowPanel'

function today() { return new Date(Date.now() + 5*60*60*1000).toISOString().slice(0,10) }
export default function EventsPage() {
  const { user } = useAuth()
  const qc = useQueryClient()
  const [params, setParams] = useSearchParams()
  const animalId = params.get('animalId')
  const roleTypes = eventTypesForRole(user?.role)
  const canCreate = roleTypes.length > 0
  const title = !canCreate ? 'Журнал событий' : user?.role === 'operator' ? 'Контрольные дойки'
    : user?.role === 'veterinarian' ? 'Ветеринарные события' : 'Добавить событие'
  const [type, setType] = useState(roleTypes[0] ?? 'movement')
  const [date, setDate] = useState(today())
  const [values, setValues] = useState<Record<string, string>>({})
  const [message, setMessage] = useState('')
  const [sourceRowId, setSourceRowId] = useState<string | null>(null)
  const operation = useRef<EventOperation | null>(null)
  const submitting = useRef(false)
  const [formEpoch, setFormEpoch] = useState(0)
  const passportQuery = useQuery({ queryKey: ['animal', animalId], queryFn: () => getAnimal(animalId!), enabled: !!animalId })
  const passport = passportQuery.data
  const allowed = eventTypesForAnimal(user?.role, passport?.identity.sex)
  const activeType = allowed.includes(type) ? type : allowed[0] ?? ''
  const selected: AnimalListItem | null = passport ? { id: passport.id, inventoryNumber: passport.identity.inventoryNumber, inj: passport.identity.inj, name: passport.identity.name, sex: passport.identity.sex, statusCategory: passport.computedState.statusCategory as AnimalListItem['statusCategory'], status: passport.computedState.status, currentGroup: passport.computedState.currentGroup, missing: passport.completeness.missing } : null
  const history = useQuery({ queryKey: ['animal-events', animalId, 'recent'], queryFn: () => getAnimalEvents(animalId!, { limit: 50, newest_first: true }), enabled: !!animalId })
  const mutation = useMutation({
    mutationFn: (form: FormData) => {
      if (!animalId) throw new Error('Выберите животное')
      if (!date || date > today()) throw new Error('Укажите дату события не в будущем')
      const data: Record<string, unknown> = {}
      for (const field of (EVENT_FIELDS[activeType] ?? [])) {
        if (activeType === 'treatment' && field.key === 'milk_withhold_days') continue
        const value = (values[field.key] ?? '').trim()
        if (field.required && !value) throw new Error(`Заполните поле «${field.label}»`)
        if (value) data[field.key] = field.type === 'number' ? Number(value) : value
      }
      if (activeType === 'treatment') Object.assign(data, readMilkFacts(form, false))
      const payload = { animalId, type: activeType, date, ...data }
      operation.current = pendingEventOperation(sessionStorage, user!.id, operation.current, payload)
      return createEvent(payload, operation.current.key)
    },
    onSuccess: async (saved) => { acknowledgeEventOperation(sessionStorage, user!.id, operation.current); operation.current = null; setMessage(`${EVENT_LABELS[saved.type]}: запись сохранена`); setValues({}); setFormEpoch(n => n + 1); await qc.invalidateQueries() },
    onSettled: () => { submitting.current = false },
  })
  return <div className="max-w-5xl space-y-4">
    <h1>{title}</h1>
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
      <section className="panel p-4"><fieldset className="space-y-4" disabled={mutation.isPending}>
        <div><span className="label">Животное</span><AnimalSelector selected={selected} changeLabel="Выбрать другое" onSelect={animal => { setMessage(''); mutation.reset(); setValues({}); setParams(animal ? { animalId: animal.id } : {}) }} /></div>
        {passportQuery.isLoading && <p className="text-text-muted">Загрузка животного…</p>}
        {passportQuery.error && <RequestFeedback message="Не удалось открыть паспорт." error={passportQuery.error} onRetry={() => void passportQuery.refetch()} />}
        {selected && <Link className="text-action" to={`/animals?animalId=${selected.id}`}>Открыть паспорт</Link>}
        {canCreate && !allowed.length && selected && <p className="text-sm text-text-secondary">{sexCategory(selected.sex) === 'male' && user?.role === 'operator' ? 'Контрольная дойка неприменима к самцу.' : 'Для этого животного нет доступных типов событий.'}</p>}
        {allowed.length > 0 && <form className="space-y-4" onSubmit={event => {
          event.preventDefault()
          if (submitting.current) return
          // Capture named fields before the pending state disables the fieldset.
          const form = new FormData(event.currentTarget)
          submitting.current = true
          setMessage('')
          mutation.mutate(form)
        }}>
          {allowed.length > 1 && <label className="block"><span className="label">Событие</span><select className="select" value={activeType} onChange={e => { setType(e.target.value); setValues({}); setMessage(''); mutation.reset() }}>{allowed.map(key => <option key={key} value={key}>{EVENT_LABELS[key]}</option>)}</select></label>}
          <label className="block"><span className="label">Дата события *</span><DateInput required value={date} max={today()} onValueChange={setDate} aria-label="Дата события" /></label>
          {(EVENT_FIELDS[activeType] ?? []).filter(field => activeType !== 'treatment' || field.key !== 'milk_withhold_days').map(field => <label className="block" key={field.key}><span className="label">{field.label}{field.required ? ' *' : ''}</span>{field.type === 'date' ? <DateInput required={field.required} value={values[field.key] ?? ''} aria-label={field.label} onValueChange={value => setValues(v => ({ ...v, [field.key]: value }))} /> : <input className="input" required={field.required} type={field.type ?? 'text'} min={field.type === 'number' ? 0 : undefined} step={field.type === 'number' ? eventFieldStep(field.key) : undefined} value={values[field.key] ?? ''} placeholder={field.key === 'from_group' ? selected?.currentGroup ?? '' : ''} onChange={e => setValues(v => ({ ...v, [field.key]: e.target.value }))} />}</label>)}
          {activeType === 'treatment' && <details className="disclosure">
            <summary>Уточнение ограничения по молоку</summary>
            <p className="text-sm text-text-secondary">Если сведений недостаточно, лечение потребует уточнения.</p>
            <MilkWithdrawalFields key={animalId + ':' + formEpoch} />
          </details>}
          {mutation.error && <RequestFeedback message={mutation.error instanceof NetworkError || (mutation.error instanceof ApiError && mutation.error.status >= 500)
            ? 'Сохранение не подтверждено. Повторите отправку с теми же данными.' : 'Событие не сохранено.'} error={mutation.error} />}
          {message && <p role="status" className="text-ok-text bg-ok-bg border border-ok-border rounded p-3">{message}</p>}
          <button className="btn-primary" disabled={!selected || mutation.isPending}>{mutation.isPending ? 'Сохранение…' : 'Сохранить событие'}</button>
        </form>}</fieldset>
      </section>
      <section className="panel overflow-hidden"><h2 className="font-semibold p-4 border-b border-border">События животного</h2>
        {!animalId && <p className="p-4 text-text-muted">Выберите животное.</p>}
        {history.isLoading && <p className="p-4 text-text-muted" role="status">Загрузка событий…</p>}
        {history.error && <div className="p-4"><RequestFeedback message="Не удалось загрузить события." error={history.error} onRetry={() => void history.refetch()} /></div>}
        {history.data && <><EventHistory events={history.data.items} onSource={setSourceRowId} />
          {selected && history.data.total > history.data.items.length && <Link className="text-action block p-3" to={`/animals?animalId=${selected.id}&tab=all`}>Все события · {history.data.total}</Link>}
        </>}
      </section>
    </div>
    {sourceRowId && <SourceRowPanel sourceRowId={sourceRowId} onClose={() => setSourceRowId(null)} />}
  </div>
}
