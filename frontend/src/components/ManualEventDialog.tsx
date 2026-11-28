import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { ApiError, cancelEvent, correctEvent, getAnimal, getEventHistory, type EventCorrection, type EventItem, type MilkFacts } from '../lib/api'
import { changedEventData, currentEventValues, editableEventFields, eventFieldStep } from '../lib/eventFields'
import { animalChoiceLabel, dateLabel, EVENT_LABELS, eventFacts, NOT_SPECIFIED, type AnimalChoice } from '../lib/presentation'
import { canChangeEvent } from '../lib/roles'
import { changedMilkFacts, readMilkFacts } from '../lib/milkRestrictions'
import MilkWithdrawalFields from './MilkWithdrawalFields'
import AnimalSelector from './AnimalSelector'
import ManualEventHistory from './ManualEventHistory'

export type ManualEventAction = { kind: 'correct' | 'cancel' | 'history'; event: EventItem }

const actionTitles = {
  correct: 'Исправление записи',
  cancel: 'Отмена записи',
  history: 'История изменений',
}

function ManualEventForm({ action, animal, role, milkConfirmation, onBusy, onSaved }: {
  action: ManualEventAction & { kind: 'correct' | 'cancel' }
  animal: AnimalChoice
  role?: string
  milkConfirmation: boolean
  onBusy: (busy: boolean) => void
  onSaved: (message: string) => void
}) {
  const queryClient = useQueryClient()
  const [event, setEvent] = useState(action.event)
  const [choice, setChoice] = useState<AnimalChoice | null | undefined>(undefined)
  const [note, setNote] = useState('')
  const [formError, setFormError] = useState('')
  const [refreshed, setRefreshed] = useState(false)
  const requestPending = useRef(false)
  const correcting = action.kind === 'correct'
  const treatment = correcting && event.type === 'treatment'
  const fields = milkConfirmation ? [] : editableEventFields(event.type).filter(field => !treatment || field.key !== 'milk_withhold_days')
  const values = currentEventValues(event.type, event.data)
  const currentAnimalId = event.animalId || animal.id
  const animalQuery = useQuery({
    queryKey: ['animal', currentAnimalId],
    queryFn: () => getAnimal(currentAnimalId),
    enabled: currentAnimalId !== animal.id,
  })
  const identity = animalQuery.data?.identity
  const owner = currentAnimalId === animal.id ? animal : {
    id: currentAnimalId, inventoryNumber: identity?.inventoryNumber ?? null, name: identity?.name ?? null, inj: identity?.inj ?? null,
  }
  const selected = choice === undefined ? owner : choice
  const canSubmit = canChangeEvent(role, event)

  const invalidate = () => Promise.all(['animal-events', 'animal', 'animals', 'herd', 'milk-restrictions'].map(key => queryClient.invalidateQueries({ queryKey: [key] })))
  const update = useMutation({
    retry: false,
    mutationFn: (body: EventCorrection) => correcting ? correctEvent(event.id, body) : cancelEvent(event.id, body),
    onSuccess: async () => {
      await Promise.all([invalidate(), queryClient.invalidateQueries({ queryKey: ['event-revisions', String(event.id)] })])
      onSaved(correcting ? 'Исправление сохранено.' : 'Запись отменена. Расчёты обновлены.')
    },
    onSettled: () => { requestPending.current = false; onBusy(false) },
  })
  const reread = useMutation({
    retry: false,
    mutationFn: () => getEventHistory(event.id),
    onSuccess: ({ event: latest }) => {
      setEvent(latest)
      setChoice(undefined)
      setNote('')
      setFormError('')
      setRefreshed(true)
      update.reset()
      void invalidate()
    },    onSettled: () => { requestPending.current = false; onBusy(false) },
  })

  const conflict = update.error instanceof ApiError && update.error.code === 'EVENT_VERSION_CONFLICT'
  const changedElsewhere = conflict || (update.error instanceof ApiError && update.error.code === 'EVENT_CANCELLED')
  const busy = update.isPending || reread.isPending

  function submit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault()
    if (requestPending.current || changedElsewhere || !canSubmit || typeof event.version !== 'number') return
    setFormError('')
    if (!milkConfirmation && !note.trim()) { setFormError('Укажите основание.'); return }
    const body: EventCorrection = { version: event.version, note: note.trim() }
    if (correcting) {
      const form = new FormData(formEvent.currentTarget)
      if (!milkConfirmation) {
        if (!selected) { setFormError('Выберите животное.'); return }
        const date = String(form.get('event-date') ?? '')
        if (!date) { setFormError('Укажите дату события.'); return }
        if (date !== event.date) body.date = date
        if (selected.id !== currentAnimalId) body.animalId = selected.id
      }
      try {
        const submittedValues = Object.fromEntries(fields.map(({ key }) => [key, String(form.get(key) ?? '')]))
        const data: NonNullable<EventCorrection['data']> = changedEventData(event.type, event.data, submittedValues)
        if (treatment) {
          const facts = readMilkFacts(form, milkConfirmation)
          Object.assign(data, changedMilkFacts(event.data, facts))
          if (milkConfirmation && facts.withdrawal_note) body.note = facts.withdrawal_note
        }
        if (Object.keys(data).length) body.data = data
      } catch (error) {
        setFormError(error instanceof Error ? error.message : 'Проверьте поля события.')
        return
      }
      if (!body.data && !body.date && !body.animalId) { setFormError('Сведения события не изменены.'); return }
    }
    requestPending.current = true
    onBusy(true)
    update.mutate(body)
  }

  return <form className="manual-event-form" onSubmit={submit}>
    {event.recordStatus === 'cancelled' && <p className="event-form-warning" role="status">Запись уже отменена. Её можно посмотреть в истории изменений.</p>}
    {refreshed && <p className="event-form-warning" role="status">Сведения перечитаны из актуальной версии. Поля формы обновлены. Проверьте и сохраните.</p>}
    <fieldset key={milkConfirmation ? `milk-${event.version}` : event.version} className="manual-event-fields" disabled={busy || changedElsewhere || !canSubmit}>
      {!milkConfirmation && (correcting ? <>
        <div className="manual-event-animal"><p className="label">Животное</p><AnimalSelector selected={selected} onSelect={setChoice} /></div>
        <label><span className="label">Дата события *</span><input className="input" type="date" name="event-date" defaultValue={event.date ?? ''} required /></label>
        {fields.map(field => <label key={field.key}>
          <span className="label">{field.label}{field.required ? ' *' : ''}</span>
          <input className="input" type={field.type ?? 'text'} name={field.key} required={field.required} defaultValue={values[field.key] ?? ''}
            min={field.type === 'number' ? 0 : undefined} step={field.type === 'number' ? eventFieldStep(field.key) : undefined} />
        </label>)}
      </> : <div className="manual-event-summary">
        <p className="event-form-warning">Запись сохранится в истории со статусом «Отменено». Она перестанет влиять на расчёты.</p>
        <dl className="event-table-facts">
          <div><dt>Животное</dt><dd>{animalQuery.isLoading ? 'Загрузка карточки…' : animalChoiceLabel(owner)}</dd></div>
          <div><dt>Дата</dt><dd>{event.date ? dateLabel(event.date) : NOT_SPECIFIED}</dd></div>
          {eventFacts(event).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </div>)}
      {treatment && (milkConfirmation
        ? <div className="manual-event-animal"><MilkWithdrawalFields initial={event.data as Partial<MilkFacts>} required /></div>
        : <details className="manual-event-animal milk-other-treatments">
          <summary>Сведения об ограничении по молоку</summary>
          <MilkWithdrawalFields initial={event.data as Partial<MilkFacts>} />
        </details>)}
      {!milkConfirmation && <label className="manual-event-reason"><span className="label">Основание *</span><textarea className="input" rows={3} maxLength={2000} required
        value={note} onChange={input => setNote(input.target.value)} /></label>}
    </fieldset>
    {formError && <p className="event-form-error" role="alert">{formError}</p>}
    {update.error && <p className="event-form-error" role="alert">{conflict ? 'Запись уже изменил другой сотрудник. Нажмите «Перечитать запись» — поля формы обновятся из актуальной версии (локальный ввод будет заменён).' : update.error.message}</p>}
    {reread.error && <p className="event-form-error" role="alert">Не удалось перечитать запись. {reread.error.message}</p>}
    <div className="manual-event-footer">
      {changedElsewhere && <button type="button" className="btn-secondary" disabled={busy} onClick={() => {
        if (requestPending.current) return
        requestPending.current = true
        onBusy(true)
        reread.mutate()
      }}>{reread.isPending ? 'Читаем запись…' : 'Перечитать запись'}</button>}
      <button type="submit" className={correcting ? 'btn-primary' : 'btn-danger'} disabled={busy || changedElsewhere || !canSubmit || (!milkConfirmation && ((correcting && !selected) || !note.trim()))}>
        {update.isPending ? 'Сохраняем…' : milkConfirmation ? 'Сохранить уточнение' : correcting ? 'Сохранить исправление' : 'Отменить запись'}
      </button>
    </div>
  </form>
}

export default function ManualEventDialog({ action, animal, role, milkConfirmation = false, onClose, onSaved }: {
  action: ManualEventAction
  animal: AnimalChoice
  role?: string
  milkConfirmation?: boolean
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal() }, [])
  return <dialog ref={dialog} className="source-dialog manual-event-dialog" aria-labelledby="manual-event-dialog-title"
    onClose={onClose} onCancel={event => { if (busy) event.preventDefault() }} onClick={event => {
      if (event.target === event.currentTarget && !busy) event.currentTarget.close()
    }}>
    <div className="source-body">
      <header className="panel-heading">
        <div><h2 id="manual-event-dialog-title">{milkConfirmation ? 'Уточнение ограничения по молоку' : actionTitles[action.kind]}</h2>
          <p className="text-sm text-text-secondary">{EVENT_LABELS[action.event.type] ?? 'Событие'}</p></div>
        <button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={() => dialog.current?.close()}><X size={20} aria-hidden="true" /></button>
      </header>
      <div className="manual-event-dialog-body">
        {action.kind === 'history' ? <ManualEventHistory id={action.event.id} animal={animal} />
          : <ManualEventForm action={{ ...action, kind: action.kind }} animal={animal} role={role} milkConfirmation={milkConfirmation} onBusy={setBusy} onSaved={onSaved} />}
      </div>
    </div>
  </dialog>
}
