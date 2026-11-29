import { useEffect, useRef, useState } from 'react'
import { CalendarDays } from 'lucide-react'
import { formatDateTyping, milkDateDisplay, milkDateInput } from '../lib/milkRestrictions'

type Props = {
  value?: string; defaultValue?: string; onValueChange?: (value: string) => void
  name?: string; required?: boolean; max?: string; className?: string; 'aria-label'?: string
}

export default function DateInput({ value, defaultValue = '', onValueChange, name, required, max, className = 'input', 'aria-label': label = 'Дата' }: Props) {
  const [text, setText] = useState(() => milkDateDisplay(value ?? defaultValue))
  const input = useRef<HTMLInputElement>(null)
  const calendar = useRef<HTMLInputElement>(null)
  useEffect(() => { if (value !== undefined) setText(milkDateDisplay(value)) }, [value])
  let iso = '', error = ''
  try {
    if (text) iso = milkDateInput(text)
    if (max && iso > max) error = 'Дата не должна быть позже ' + milkDateDisplay(max) + '.'
  } catch (reason) { error = reason instanceof Error ? reason.message : 'Проверьте дату.' }
  useEffect(() => { input.current?.setCustomValidity(error) }, [error])
  function update(raw: string) {
    const formatted = formatDateTyping(raw)
    setText(formatted)
    if (!formatted) onValueChange?.('')
    else {
      try {
        const parsed = milkDateInput(formatted)
        if (!max || parsed <= max) onValueChange?.(parsed)
      } catch { /* Preserve unfinished input; native validity prevents saving it. */ }
    }
  }
  return <span className="date-input-control">
    <input ref={input} className={className} type="text" inputMode="numeric" autoComplete="off"
      aria-label={label} placeholder="ДД.ММ.ГГГГ" required={required} value={text} maxLength={10}
      onChange={event => {
        const element = event.currentTarget
        const digitsBefore = element.value.slice(0, element.selectionStart ?? element.value.length).replace(/\D/g, '').length
        const formatted = formatDateTyping(element.value)
        update(element.value)
        let position = 0, digits = 0
        while (position < formatted.length && digits < digitsBefore) {
          if (/\d/.test(formatted[position])) digits++
          position++
        }
        requestAnimationFrame(() => { if (document.activeElement === element) element.setSelectionRange(position, position) })
      }} onBlur={() => { if (text && error) input.current?.reportValidity() }} />
    {name && <input type="hidden" name={name} value={iso} />}
    <input ref={calendar} type="date" className="sr-only" tabIndex={-1} aria-label={label + ': календарь'} value={iso} max={max}
      onChange={event => update(event.target.value)} />
    <button type="button" className="date-input-calendar" aria-label={'Выбрать в календаре: ' + label} title="Выбрать в календаре"
      onClick={() => { if (calendar.current?.showPicker) calendar.current.showPicker(); else calendar.current?.focus() }}>
      <CalendarDays size={16} aria-hidden="true" />
    </button>
  </span>
}
