import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getAnimals } from '../lib/api'
import { animalChoiceLabel, type AnimalChoice } from '../lib/presentation'

export default function AnimalSelector({ selected, onSelect, changeLabel = 'Изменить животное' }: {
  selected: AnimalChoice | null
  onSelect: (animal: AnimalChoice | null) => void
  changeLabel?: string
}) {
  const [input, setInput] = useState('')
  const [search, setSearch] = useState('')
  const query = useQuery({
    queryKey: ['animals', 'event-animal-picker', search],
    queryFn: () => getAnimals({ search, limit: 10 }),
    enabled: search.length >= 2 && !selected,
  })

  if (selected) return <div className="flex flex-wrap items-center gap-2">
    <div className="min-w-0 flex-1 rounded border border-border bg-primary-bg px-3 py-2 text-sm break-words">{animalChoiceLabel(selected)}</div>
    <button type="button" className="btn-secondary" onClick={() => onSelect(null)}>{changeLabel}</button>
  </div>

  const submit = () => setSearch(input.trim())
  return <div className="space-y-2">
    <div className="flex gap-2">
      <input className="input min-w-0 flex-1" aria-label="Поиск животного" placeholder="Инв. №, ИНЖ, кличка" value={input} onChange={event => setInput(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit() } }} />
      <button type="button" className="btn-secondary" onClick={submit}>Найти</button>
    </div>
    {search.length === 1 && <p className="text-text-muted text-sm">Введите хотя бы два символа.</p>}
    {query.isLoading && <p role="status" className="text-text-muted text-sm">Поиск…</p>}
    {query.error && <div><p role="alert" className="text-err-text text-sm">Не удалось найти животное. {query.error.message}</p>
      <button type="button" className="text-action" onClick={() => void query.refetch()}>Повторить поиск</button></div>}
    {query.data?.items.length === 0 && <p className="text-text-muted text-sm">Совпадений нет.</p>}
    {!!query.data?.items.length && <ul className="max-h-48 overflow-y-auto rounded border border-border">
      {query.data.items.map(animal => <li key={animal.id} className="border-b border-border last:border-0">
        <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-surface" onClick={() => { onSelect(animal); setInput(''); setSearch('') }}>
          {animalChoiceLabel(animal)}
        </button>
      </li>)}
    </ul>}
  </div>
}
