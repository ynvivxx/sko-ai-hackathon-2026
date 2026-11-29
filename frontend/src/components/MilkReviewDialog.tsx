import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { ApiError, reviewMilkTreatment, type MilkFacts, type MilkTreatment } from '../lib/api'
import { formatMilkTime, readMilkFacts, treatmentMilkFacts, mergeMilkFacts, MILK_FACT_LABELS } from '../lib/milkRestrictions'
import MilkWithdrawalFields from './MilkWithdrawalFields'

export default function MilkReviewDialog({ treatment, reread, onClose, onSaved }: {
  treatment: MilkTreatment
  reread: (eventId: number) => Promise<MilkTreatment>
  onClose: () => void
  onSaved: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const locked = useRef(false)
  const [record, setRecord] = useState(treatment)
  const [draft, setDraft] = useState(() => treatmentMilkFacts(treatment))
  const submitted = useRef<MilkFacts | null>(null)
  const [collisions, setCollisions] = useState<{ key: keyof MilkFacts; local: MilkFacts[keyof MilkFacts]; remote: MilkFacts[keyof MilkFacts] }[]>([])
  const [fieldError, setFieldError] = useState('')
  const [refreshed, setRefreshed] = useState(false)
  // Incremented after each successful re-read; used as key to force-remount
  // MilkWithdrawalFields so defaultValue inputs reflect the latest server state.
  const [formKey, setFormKey] = useState(0)
  const client = useQueryClient()
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal() }, [])

  const save = useMutation({
    retry: false,
    mutationFn: (body: Parameters<typeof reviewMilkTreatment>[1]) => reviewMilkTreatment(record.eventId, body),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['milk-restrictions'] })
      onSaved()
    },
    onSettled: () => { locked.current = false },
  })
  const load = useMutation({
    retry: false,
    mutationFn: () => reread(record.eventId),
    onSuccess: latest => {
      const remote = treatmentMilkFacts(latest)
      const local = submitted.current ?? draft
      const merged = mergeMilkFacts(treatmentMilkFacts(record), local, remote)
      setDraft(merged.facts)
      setCollisions(merged.conflicts.map(key => ({ key, local: local[key], remote: remote[key] })))
      submitted.current = null
      setRecord(latest)
      setRefreshed(true)
      setFormKey(k => k + 1)
      save.reset()
    },
    onSettled: () => { locked.current = false },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 409
  const busy = save.isPending || load.isPending

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked.current || conflict || collisions.length) return
    setFieldError('')
    let facts
    try {
      facts = readMilkFacts(new FormData(event.currentTarget), true)
    } catch (error) {
      setFieldError(error instanceof Error ? error.message : 'Проверьте поля уточнения.')
      return
    }
    locked.current = true
    submitted.current = facts
    setRefreshed(false)
    save.mutate({ ...facts, eventVersion: record.eventVersion, reviewVersion: record.reviewVersion })
  }

  return <dialog ref={dialog} className="source-dialog manual-event-dialog" aria-labelledby="milk-review-title"
    onClose={onClose} onCancel={event => { if (locked.current) event.preventDefault() }} onClick={event => {
      if (event.target === event.currentTarget && !locked.current) event.currentTarget.close()
    }}>
    <div className="source-body">
      <header className="panel-heading"><div><h2 id="milk-review-title">Уточнение ограничения по молоку</h2><p className="text-sm text-text-secondary">{treatment.drug || 'Лечение из Excel'}</p></div>
        <button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={() => dialog.current?.close()}><X size={20} aria-hidden="true" /></button>
      </header>
      <form className="manual-event-dialog-body manual-event-form" onSubmit={submit}>
        {refreshed && <div role="status" className="event-form-warning">Сведения перечитаны. Неизменённые поля обновлены с сервера, ваши изменения сохранены. При расхождении одного поля выберите значение. Проверьте результат и сохраните явно.
          {record.review && <p>Последнее уточнение: {record.review.reviewedBy} · {formatMilkTime(record.review.reviewedAt)}{record.basis ? ' · ' + record.basis : ''}</p>}
        </div>}
        {collisions.map(item => <div className="event-form-warning" key={item.key} role="group" aria-label={'Конфликт: ' + MILK_FACT_LABELS[item.key]}>
          <p><strong>{MILK_FACT_LABELS[item.key]}</strong> изменено вами и другим сотрудником.</p>
          {(['local','remote'] as const).map(origin => {
            const value = item[origin]
            const label = value == null || value === '' ? 'Не указано' : typeof value === 'boolean' ? value ? 'Завершено' : 'Продолжается' : String(value)
            return <button type="button" className="btn-secondary" key={origin} onClick={() => {
              setDraft(previous => ({ ...previous, [item.key]: value }))
              setCollisions(previous => previous.filter(other => other.key !== item.key))
              setFormKey(k => k + 1)
            }}>{origin === 'local' ? 'Оставить моё' : 'Принять с сервера'}: {label}</button>
          })}
        </div>)}
        <fieldset key={formKey} disabled={busy || conflict || collisions.length > 0}><MilkWithdrawalFields initial={draft} required /></fieldset>
        {fieldError && <p role="alert" className="event-form-error">{fieldError}</p>}
        {save.error && <p role="alert" className="event-form-error">{conflict ? 'Запись уже изменил другой сотрудник. Нажмите «Перечитать запись»: ваши изменения будут сопоставлены с актуальными сведениями.' : save.error.message}</p>}
        {load.error && <p role="alert" className="event-form-error">Не удалось перечитать запись. {load.error.message}</p>}
        <div className="manual-event-footer">
          {conflict && <button type="button" className="btn-secondary" disabled={busy} onClick={() => {
            if (locked.current) return
            locked.current = true
            load.mutate()
          }}>{load.isPending ? 'Читаем запись…' : 'Перечитать запись'}</button>}
          <button type="submit" className="btn-primary" disabled={busy || conflict || collisions.length > 0}>{save.isPending ? 'Сохраняем…' : 'Сохранить уточнение'}</button>
        </div>
      </form>
    </div>
  </dialog>
}
