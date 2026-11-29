import DateInput from './DateInput'
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, correctFields, getAnimal, type AnimalPassport } from '../lib/api'
import { mergeRecord } from '../lib/mergeEdits'

const FIELDS = [
  ['inventory_number', 'Инвентарный номер', 'inventoryNumber'],
  ['sex', 'Пол (самец/самка; пусто — не подтверждён)', 'sex'],
  ['name', 'Кличка', 'name'], ['breed', 'Порода', 'breed'], ['birth_date', 'Дата рождения', 'birthDate'],
  ['mother', 'Мать (номер или исходное обозначение)', 'mother'], ['father', 'Отец (код или исходное обозначение)', 'father'],
  ['current_group', 'Группа на текущую дату', 'currentGroup'],
] as const

function passportValues(passport: AnimalPassport): Record<string,string> {
  return Object.fromEntries(FIELDS.map(([key, , source]) => [key, (source === 'currentGroup' ? passport.computedState.currentGroup : passport.identity[source]) ?? '']))
}

export default function PassportEditor({ passport, onClose }: { passport: AnimalPassport; onClose: () => void }) {
  const qc = useQueryClient()
  const [initial,setInitial] = useState(()=>passportValues(passport))
  const [fields, setFields] = useState<Record<string, string>>(initial)
  const [version,setVersion] = useState(passport.fieldVersion)
  const [reading,setReading] = useState(false)
  const [reloadError,setReloadError] = useState('')
  const [refreshed,setRefreshed] = useState(false)
  const [collisions,setCollisions] = useState<{key:string;local:string;remote:string}[]>([])
  const [note, setNote] = useState('')
  const changes = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value.trim() !== initial[key]))
  const mutation = useMutation({
    mutationFn: () => correctFields(passport.id, changes, note, version),
    onSuccess: async () => { await qc.invalidateQueries(); onClose() },
  })
  const conflict = mutation.error instanceof ApiError && mutation.error.code === 'PASSPORT_VERSION_CONFLICT'
  const blocked = mutation.isPending || reading || conflict || collisions.length>0
  const reread = async () => {
    if (reading) return
    setReading(true);setReloadError('')
    try {
      const latest=await getAnimal(passport.id)
      const remote=passportValues(latest)
      const merged=mergeRecord(initial,changes,remote)
      setFields(merged.values);setCollisions(merged.conflicts.map(key=>({key,local:fields[key],remote:remote[key]})))
      setInitial(remote);setVersion(latest.fieldVersion);setRefreshed(true);mutation.reset()
    } catch (error) {setReloadError(error instanceof Error ? error.message : 'Не удалось перечитать паспорт')}
    finally {setReading(false)}
  }
  return <div className="panel p-4 space-y-3">
    <div className="flex justify-between gap-3"><h2 className="font-semibold">Исправить сведения паспорта</h2><button className="text-text-secondary" onClick={onClose}>Отмена</button></div>
    <p className="text-xs text-text-secondary">Исправление сохраняется отдельно от Excel с автором и основанием. Реальный перевод в другую группу оформляйте событием «Перемещение».</p>
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (!blocked) mutation.mutate() }}>
      {refreshed && <p role="status">Неизменённые поля обновлены с сервера. Ваш ввод и основание сохранены; спорные поля требуют выбора.</p>}
      {collisions.map(item=><div className="event-form-warning" key={item.key}><p>{FIELDS.find(([key])=>key===item.key)?.[1] ?? item.key}: изменено с обеих сторон.</p>{(['local','remote'] as const).map(origin=><button type="button" className="btn-secondary" key={origin} onClick={()=>{setFields(previous=>({...previous,[item.key]:item[origin]}));setCollisions(previous=>previous.filter(other=>other.key!==item.key))}}>{origin==='local' ? 'Оставить моё' : 'Принять с сервера'}: {item[origin] || 'Не указано'}</button>)}</div>)}
      <fieldset disabled={blocked}><div className="grid grid-cols-1 xl:grid-cols-2 gap-3">{FIELDS.map(([key, label]) => <label className="block" key={key}><span className="label">{label}</span>{key === 'birth_date' ? <DateInput value={fields[key]} aria-label={label} onValueChange={value => setFields(f => ({ ...f, [key]: value }))} /> : <input className="input" type="text" value={fields[key]} onChange={e => setFields(f => ({ ...f, [key]: e.target.value }))} />}</label>)}</div></fieldset>
      <label className="block"><span className="label">Основание исправления *</span><input className="input" required value={note} onChange={e => setNote(e.target.value)} placeholder="Например: сверено с журналом зоотехника" /></label>
      {mutation.error && <p role="alert" className="text-err-text">{mutation.error.message}</p>}
      {conflict && <button type="button" className="btn-secondary" disabled={reading} onClick={()=>void reread()}>{reading ? 'Читаем…' : 'Перечитать и сравнить поля'}</button>}
      {reloadError && <p role="alert" className="text-err-text">{reloadError}</p>}
      <button className="btn-primary" disabled={blocked || !note.trim() || !Object.keys(changes).length}>{mutation.isPending ? 'Сохранение…' : 'Сохранить исправления'}</button>
    </form>
  </div>
}
