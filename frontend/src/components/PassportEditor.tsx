import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, correctFields, type AnimalPassport } from '../lib/api'

const FIELDS = [
  ['inventory_number', 'Инвентарный номер', 'inventoryNumber'],
  ['sex', 'Пол (самец/самка; пусто — не подтверждён)', 'sex'],
  ['name', 'Кличка', 'name'], ['breed', 'Порода', 'breed'], ['birth_date', 'Дата рождения', 'birthDate'],
  ['mother', 'Мать (номер или исходное обозначение)', 'mother'], ['father', 'Отец (код или исходное обозначение)', 'father'],
  ['current_group', 'Группа на текущую дату', 'currentGroup'],
] as const

export default function PassportEditor({ passport, onClose }: { passport: AnimalPassport; onClose: () => void }) {
  const qc = useQueryClient()
  const initial = Object.fromEntries(FIELDS.map(([key, , source]) => [key, (source === 'currentGroup' ? passport.computedState.currentGroup : passport.identity[source]) ?? '']))
  const [fields, setFields] = useState<Record<string, string>>(initial)
  const [note, setNote] = useState('')
  const changes = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value.trim() !== initial[key]))
  const mutation = useMutation({
    mutationFn: () => correctFields(passport.id, changes, note, passport.fieldVersion),
    onSuccess: async () => { await qc.invalidateQueries(); onClose() },
  })
  return <div className="panel p-4 space-y-3">
    <div className="flex justify-between gap-3"><h2 className="font-semibold">Исправить сведения паспорта</h2><button className="text-text-secondary" onClick={onClose}>Отмена</button></div>
    <p className="text-xs text-text-secondary">Исправление сохраняется отдельно от Excel с автором и основанием. Реальный перевод в другую группу оформляйте событием «Перемещение».</p>
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (!mutation.isPending) mutation.mutate() }}>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">{FIELDS.map(([key, label]) => <label className="block" key={key}><span className="label">{label}</span><input className="input" type={key === 'birth_date' ? 'date' : 'text'} value={fields[key]} onChange={e => setFields(f => ({ ...f, [key]: e.target.value }))} /></label>)}</div>
      <label className="block"><span className="label">Основание исправления *</span><input className="input" required value={note} onChange={e => setNote(e.target.value)} placeholder="Например: сверено с журналом зоотехника" /></label>
      {mutation.error && <p role="alert" className="text-err-text">{mutation.error.message}</p>}
      {mutation.error instanceof ApiError && mutation.error.code === 'PASSPORT_VERSION_CONFLICT' && <button type="button" className="btn-secondary" onClick={async () => { await qc.invalidateQueries({queryKey:['animal']}); onClose() }}>Перечитать паспорт и закрыть старую форму</button>}
      <button className="btn-primary" disabled={mutation.isPending || !note.trim() || !Object.keys(changes).length}>{mutation.isPending ? 'Сохранение…' : 'Сохранить исправления'}</button>
    </form>
  </div>
}
