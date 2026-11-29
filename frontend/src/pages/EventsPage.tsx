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

function today() { return new Date(Date.now() + 5*60*60*1000).toISOString().slice(0,10) }
export default function EventsPage() {
  const { user } = useAuth()
  const qc = useQueryClient()
  const [params, setParams] = useSearchParams()
  const animalId = params.get('animalId')
  const roleTypes = eventTypesForRole(user?.role)
  const canCreate = roleTypes.length > 0
  const [type, setType] = useState(roleTypes[0] ?? 'movement')
  const [date, setDate] = useState(today())
  const [values, setValues] = useState<Record<string, string>>({})
  const [message, setMessage] = useState('')
  const operation = useRef<EventOperation | null>(null)
  const submitting = useRef(false)
  const eventForm = useRef<HTMLFormElement>(null)
  const [formEpoch, setFormEpoch] = useState(0)
  const passportQuery = useQuery({ queryKey: ['animal', animalId], queryFn: () => getAnimal(animalId!), enabled: !!animalId })
  const passport = passportQuery.data
  const allowed = eventTypesForAnimal(user?.role, passport?.identity.sex)
  const activeType = allowed.includes(type) ? type : allowed[0] ?? ''
  const selected: AnimalListItem | null = passport ? { id: passport.id, inventoryNumber: passport.identity.inventoryNumber, inj: passport.identity.inj, name: passport.identity.name, sex: passport.identity.sex, statusCategory: passport.computedState.statusCategory as AnimalListItem['statusCategory'], status: passport.computedState.status, currentGroup: passport.computedState.currentGroup, missing: passport.completeness.missing } : null
  const history = useQuery({ queryKey: ['animal-events', animalId, 'recent'], queryFn: () => getAnimalEvents(animalId!, { limit: 50, newest_first: true }), enabled: !!animalId })
  const mutation = useMutation({
    mutationFn: () => {
      if (!animalId) throw new Error('Выберите животное')
      if (!date || date > today()) throw new Error('Укажите дату события не в будущем')
      const data: Record<string, unknown> = {}
      for (const field of (EVENT_FIELDS[activeType] ?? [])) {
        if (activeType === 'treatment' && field.key === 'milk_withhold_days') continue
        const value = (values[field.key] ?? '').trim()
        if (field.required && !value) throw new Error(`Заполните поле «${field.label}»`)
        if (value) data[field.key] = field.type === 'number' ? Number(value) : value
      }
      if (activeType === 'treatment') {
        if (!eventForm.current) throw new Error('Форма лечения недоступна')
        Object.assign(data, readMilkFacts(new FormData(eventForm.current), false))
      }
      const payload = { animalId, type: activeType, date, ...data }
      operation.current = pendingEventOperation(sessionStorage, user!.id, operation.current, payload)
      return createEvent(payload, operation.current.key)
    },
    onSuccess: async (saved) => { acknowledgeEventOperation(sessionStorage, user!.id, operation.current); operation.current = null; setMessage(`${EVENT_LABELS[saved.type]}: запись сохранена`); setValues({}); setFormEpoch(n => n + 1); await qc.invalidateQueries() },
    onSettled: () => { submitting.current = false },
  })
  return <div className="max-w-5xl space-y-4">
    <div><h1>{canCreate ? 'Добавить событие' : 'Журнал событий'}</h1><p className="text-text-secondary mt-1">{canCreate ? 'Запишите то, что произошло с животным. Исправление исходных сведений доступно отдельно в паспорте.' : 'Выберите животное, чтобы просмотреть его события и историю изменений. Вашей роли доступен просмотр.'}</p></div>
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
      <section className="panel p-4"><fieldset className="space-y-4" disabled={mutation.isPending}>
        <div><span className="label">Животное</span><AnimalSelector selected={selected} onSelect={animal => { setMessage(''); mutation.reset(); setValues({}); setParams(animal ? { animalId: animal.id } : {}) }} /></div>
        {passportQuery.isLoading && <p className="text-text-muted">Загрузка животного…</p>}
        {passportQuery.error && <p role="alert" className="text-err-text">Не удалось открыть животное: {passportQuery.error.message}</p>}
        {sexCategory(passport?.identity.sex) === 'male' && <p className="text-sm text-text-secondary">Выбран самец: дойка, осеменение и отёл недоступны. Ошибочные записи из Excel разбираются через «Качество данных».</p>}
        {selected && <div className="text-xs text-text-secondary">Текущая группа: {selected.currentGroup || 'не указана'}. <Link className="text-primary underline" to={`/animals?animalId=${selected.id}`}>Открыть паспорт</Link></div>}
        {!allowed.length ? <p className="text-text-secondary">{canCreate ? 'Для выбранного животного у вашей роли нет доступных типов событий. Откройте паспорт или обратитесь к ответственному специалисту.' : 'Создание, исправление и отмена событий выполняются ответственными специалистами. Здесь вы можете проверить записи и их историю.'}</p> : <form ref={eventForm} className="space-y-4" onSubmit={event => { event.preventDefault(); setMessage(''); if (!submitting.current) { submitting.current = true; mutation.mutate() } }}>
          <label className="block"><span className="label">Что произошло</span><select className="select" value={activeType} onChange={e => { setType(e.target.value); setValues({}); setMessage(''); mutation.reset() }}>{allowed.map(key => <option key={key} value={key}>{EVENT_LABELS[key]}</option>)}</select></label>
          <label className="block"><span className="label">Дата события *</span><DateInput required value={date} max={today()} onValueChange={setDate} aria-label="Дата события" /></label>
          {(EVENT_FIELDS[activeType] ?? []).filter(field => activeType !== 'treatment' || field.key !== 'milk_withhold_days').map(field => <label className="block" key={field.key}><span className="label">{field.label}{field.required ? ' *' : ''}</span>{field.type === 'date' ? <DateInput required={field.required} value={values[field.key] ?? ''} aria-label={field.label} onValueChange={value => setValues(v => ({ ...v, [field.key]: value }))} /> : <input className="input" required={field.required} type={field.type ?? 'text'} min={field.type === 'number' ? 0 : undefined} step={field.type === 'number' ? eventFieldStep(field.key) : undefined} value={values[field.key] ?? ''} placeholder={field.key === 'from_group' ? selected?.currentGroup ?? '' : ''} onChange={e => setValues(v => ({ ...v, [field.key]: e.target.value }))} />}</label>)}
          {activeType === 'treatment' && <section><h2 className="font-semibold">Сведения об ограничении по молоку</h2><p className="text-sm text-text-secondary">Неизвестные сведения можно оставить пустыми: лечение сохранится и потребует уточнения. Срок рассчитывает сервер по подтверждённым данным.</p><MilkWithdrawalFields key={animalId + ':' + formEpoch} /></section>}
          {mutation.error && <p role="alert" className="text-err-text bg-err-bg border border-err-border rounded p-3">{mutation.error.message}{(mutation.error instanceof NetworkError || (mutation.error instanceof ApiError && mutation.error.status >= 500)) && <span className="block mt-2">Результат отправки не подтверждён. Повторите отправку без изменения полей — второе событие не создастся.</span>}</p>}
          {message && <p role="status" className="text-ok-text bg-ok-bg border border-ok-border rounded p-3">{message}</p>}
          <button className="btn-primary" disabled={!selected || mutation.isPending}>{mutation.isPending ? 'Сохранение…' : 'Сохранить событие'}</button>
        </form>}</fieldset>
      </section>
      <section className="panel overflow-hidden"><h2 className="font-semibold p-4 border-b border-border">История выбранного животного</h2>{!animalId && <p className="p-4 text-text-muted">Выберите животное, чтобы увидеть его записи.</p>}{history.isLoading && <p className="p-4 text-text-muted">Загрузка…</p>}{history.error && <div className="p-4"><p className="text-err-text">Не удалось получить историю</p><button className="btn-secondary mt-2" onClick={() => history.refetch()}>Повторить</button></div>}{history.data && <><EventHistory events={history.data.items} /><p className="p-3 text-xs text-text-muted border-t border-border">Показано {history.data.items.length} из {history.data.total}. Полная история доступна в паспорте.</p></>}</section>
    </div>
  </div>
}
