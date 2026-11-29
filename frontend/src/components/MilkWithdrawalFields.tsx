import { useRef, useState } from 'react'
import type { MilkFacts } from '../lib/api'
import { milkTimeParts, milkDateInput, milkDateDisplay } from '../lib/milkRestrictions'

function MilkDateInput({ name, initial }: { name: string; initial: string }) {
  const [value, setValue] = useState(() => milkDateDisplay(initial))
  const calendar = useRef<HTMLInputElement>(null)
  let iso = ''
  try { if (value) iso = milkDateInput(value) } catch { /* Keep incomplete keyboard input until validation. */ }
  return <div>
    <label><span className="label">Дата</span><input name={name} className="input" type="text" inputMode="numeric"
      placeholder="ДД.ММ.ГГГГ" autoComplete="off" value={value} onChange={event => setValue(event.target.value)} /></label>
    <div className="relative">
      <input ref={calendar} type="date" className="sr-only" tabIndex={-1} aria-label="Дата в календаре" value={iso}
        onChange={event => setValue(milkDateDisplay(event.target.value))} />
      <button type="button" className="text-action text-xs" onClick={() => {
        if (calendar.current?.showPicker) calendar.current.showPicker()
        else calendar.current?.focus()
      }}>Выбрать в календаре</button>
    </div>
  </div>
}

function MilkTimestampFields({ prefix, label, value }: { prefix: string; label: string; value?: string | null }) {
  const parts = milkTimeParts(value)
  return <fieldset className="milk-time-fields">
    <legend className="label">{label}</legend>
    <div>
      <MilkDateInput name={prefix + '_date'} initial={parts.date} />
      <label><span className="label">Время</span><input name={prefix + '_time'} className="input" type="time" step="1" defaultValue={parts.time} /></label>
      <label><span className="label">Часовой пояс</span><input name={prefix + '_offset'} className="input" placeholder="+05:00" maxLength={6} defaultValue={parts.offset} /></label>
    </div>
  </fieldset>
}

export default function MilkWithdrawalFields({ initial, required = false }: { initial?: Partial<MilkFacts>; required?: boolean }) {
  const completed = initial?.treatment_completed == null ? '' : initial.treatment_completed ? 'yes' : 'no'
  return <div className="milk-fact-fields">
    <label><span className="label">Лечение завершено{required ? ' *' : ''}</span>
      <select className="select" name="treatment_completed" required={required} defaultValue={completed}>
        <option value="">Не уточнено</option><option value="yes">Завершено</option><option value="no">Продолжается</option>
      </select>
    </label>
    <MilkTimestampFields prefix="last_administration_at" label="Фактическое последнее введение" value={initial?.last_administration_at} />
    <label><span className="label">Период ожидания, дней</span>
      <input className="input" name="milk_withhold_days" type="number" min={0} step="any" defaultValue={initial?.milk_withhold_days ?? ''} />
    </label>
    <MilkTimestampFields prefix="milk_restriction_until" label="Подтверждённое окончание ограничения" value={initial?.milk_restriction_until} />
    <label className="milk-fact-note"><span className="label">Основание уточнения{required ? ' *' : ''}</span>
      <textarea className="input" name="withdrawal_note" rows={3} maxLength={2000} required={required} defaultValue={initial?.withdrawal_note ?? ''} />
    </label>
  </div>
}
