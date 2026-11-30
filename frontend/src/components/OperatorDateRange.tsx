import { useState } from 'react'
import DateInput from './DateInput'
import { operatorFarmToday, operatorPeriodPresets, recentOperatorPeriod } from '../lib/operatorAnalytics'

type Period = { from: string; to: string }

function PeriodForm({ from, to, today, onPeriod }: Period & { today: string; onPeriod: (period: Period) => void }) {
  const [invalidOrder, setInvalidOrder] = useState(false)
  return <form className="operator-period-form" onSubmit={event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const from = String(fields.get('date_from') || '')
    const to = String(fields.get('date_to') || '')
    if (!from || !to || from > to) {
      setInvalidOrder(true)
      return
    }
    setInvalidOrder(false)
    onPeriod({ from, to })
  }}>
    <label><span className="label">С даты</span>
      <DateInput aria-label="С даты" name="date_from" defaultValue={from} max={today} required onValueChange={() => setInvalidOrder(false)} />
    </label>
    <label><span className="label">По дату</span>
      <DateInput aria-label="По дату" name="date_to" defaultValue={to} max={today} required onValueChange={() => setInvalidOrder(false)} />
    </label>
    <button className="btn-primary" type="submit">Применить</button>
    {invalidOrder && <p role="alert">Дата начала должна быть не позже даты окончания.</p>}
  </form>
}

export default function OperatorDateRange({ date, period, onDate, onPeriod }: {
  date?: string
  period?: Period
  onDate: (date: string) => void
  onPeriod: (period: Period) => void
}) {
  const today = operatorFarmToday()
  return <section className="date-control operator-date-picker" aria-label="Даты контроля">
    <div className="operator-date-modes">
      <label><span className="sr-only">Режим дат</span><select className="select" value={period ? 'period' : 'date'} onChange={event => {
        if (event.target.value === 'period') onPeriod(recentOperatorPeriod(operatorPeriodPresets[1]))
        else onDate(period?.to || '')
      }}><option value="date">На дату</option><option value="period">За период</option></select></label>
      {!period && <DateInput aria-label="Дата среза" value={date ?? ''} onValueChange={onDate} />}
    </div>
    {period && <>
      <div className="operator-period-presets" role="group" aria-label="Последние периоды">
        {operatorPeriodPresets.map(preset => {
          const dates = recentOperatorPeriod(preset)
          return <button type="button" className="text-action" key={preset.key}
            aria-pressed={period.from === dates.from && period.to === dates.to}
            onClick={() => onPeriod(dates)}>{preset.label}</button>
        })}
      </div>
      <PeriodForm key={period.from + '/' + period.to} {...period} today={today} onPeriod={onPeriod} />
    </>}
  </section>
}
