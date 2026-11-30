import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { getLactations } from '../lib/api'
import { dateLabel, type AnimalChoice } from '../lib/presentation'
import { useAuth } from '../contexts/AuthContext'
import RequestFeedback from './RequestFeedback'
import { EventsTable } from './PassportEventSection'
import ManualEventDialog, { type ManualEventAction } from './ManualEventDialog'
import OperatorMilkHistory from './OperatorMilkHistory'
import { operatorControlReturn, operatorRefreshOptions } from '../lib/operatorAnalytics'

const PAGE_SIZE=30
const number=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2})
const value=(n:number|null)=>n===null?'Нет достоверных измерений':number.format(n)
const reasons: Record<string,string>={TEST_DATE_UNKNOWN:'Дата дойки отсутствует или некорректна',NO_RECORDED_CALVING:'До дойки нет зарегистрированного отёла',INVALID_DIM:'Дни лактации требуют проверки',DIM_MISMATCH:'Дни лактации не совпадают с датой отёла'}
const warnings: Record<string,string>={LACTATION_NUMBER_UNCONFIRMED:'Номер лактации отсутствует или противоречив: период показан по дате отёла.',REPEATED_LACTATION_NUMBER:'Такой номер встречается у нескольких периодов. Периоды по разным датам не объединены.',DUPLICATE_TEST_DATE:'На одну дату есть несколько доек. Эти значения исключены из среднего и максимума до уточнения.'}

export default function LactationsPanel({ animal, importId, asOf, onSource, onDraftChange }: {
  animal: AnimalChoice; importId?: string; asOf?: string; onSource: (id: string) => void; onDraftChange?: (open: boolean) => void
}) {
  const {user}=useAuth()
  const [params,setParams]=useSearchParams()
  const [action,setAction]=useState<ManualEventAction|null>(null)
  const [notice,setNotice]=useState('')
  const period=params.get('lactation')||undefined
  const rawOffset=Number(params.get('lactation_offset'))
  const offset=Number.isSafeInteger(rawOffset)&&rawOffset>0?rawOffset:0
  const query=useQuery({
    ...(user?.role === 'operator' ? operatorRefreshOptions : {}),
    queryKey:['animal-events',animal.id,'lactations',importId,asOf,period,offset],
    queryFn:()=>getLactations(animal.id,{import_id:importId,as_of:asOf,period_id:period,limit:PAGE_SIZE,offset})})
  const data=query.data
  const selected=data?.periods.find(p=>p.id===data.selectedPeriodId)
  function selectAction(next: ManualEventAction | null) {
    setAction(next)
    onDraftChange?.(!!next && next.kind !== 'history')
  }
  function update(nextPeriod?:string,nextOffset=0) {
    const next=new URLSearchParams(params)
    if(nextPeriod) next.set('lactation',nextPeriod);else next.delete('lactation')
    if(nextOffset) next.set('lactation_offset',String(nextOffset));else next.delete('lactation_offset')
    setParams(next)
  }
  return <section className="panel">
    <div className="panel-heading"><h2>Удои по лактациям</h2></div>
    {query.isPending&&<p className="section-note" role="status">Загрузка лактаций…</p>}
    {query.error&&<div className="section-note"><RequestFeedback message={data ? 'Не удалось обновить лактации. Показаны последние полученные данные.' : 'Не удалось загрузить лактации.'} error={query.error} onRetry={() => void query.refetch()} />{period && <button className="text-action" onClick={()=>update()}>Сбросить выбор периода</button>}</div>}
    {data&&<>
      <div className="section-note space-y-3">
        <label className="block"><span className="label">Лактация / период</span><select className="select" aria-label="Лактация / период" value={data.selectedPeriodId} onChange={e=>update(e.target.value)}>
          {data.periods.map(p=><option key={p.id} value={p.id}>{p.number===null?'Номер не уточнён':'Лактация № '+p.number} · отёл {dateLabel(p.startDate)} · доек {p.testCount}</option>)}
          <option value="unassigned">Без однозначной лактации · {data.unassignedCount}</option>
        </select></label>
        {selected&&<>
          <dl className="profile-fields" style={{padding:0}}>
            <div><dt>Среднее по контрольным дойкам, кг</dt><dd>{value(selected.averageMilkKg)}</dd></div>
            <div><dt>Максимум контрольных доек, кг</dt><dd>{value(selected.maxMilkKg)}</dd></div>
          </dl>
        </>}
      </div>
      {user?.role === 'operator' && <OperatorMilkHistory animalId={data.animalId} asOf={data.asOfDate}
        importId={data.importId} period={data.selectedPeriodId} back={operatorControlReturn(params.get('control'))}
        onSource={onSource} onHistory={event => selectAction({ kind: 'history', event })} />}
      <details className="passport-detail disclosure">
        <summary>О периоде, расчёте и источниках</summary>
        <p>Контрольных доек: {data.testCount} · распределено: {data.assignedCount} · требуют проверки: {data.unassignedCount}.</p>
        {selected && <>
          <p>Измерений для расчёта: {selected.validMeasurementCount} из {selected.testCount}. Исключено: {selected.excludedMetricCount}.</p>
          <p>Отёл: {dateLabel(selected.startDate)}. Следующий отёл: {selected.nextCalvingDate ? dateLabel(selected.nextCalvingDate) : 'Не указано'}.</p>
          <p>Даты доек: {selected.firstTestDate ? dateLabel(selected.firstTestDate) + ' — ' + dateLabel(selected.lastTestDate) : 'Не указано'}. Расчёт сделан по контрольным дойкам.</p>
          {selected.warnings.map(code => <p key={code}>{warnings[code] ?? 'Период требует сверки.'}</p>)}
          <div className="flex gap-3 flex-wrap">{selected.calvingEvents.map(event => event.source?.sourceRowId != null
            ? <button type="button" className="text-action" key={event.id} onClick={() => onSource(String(event.source!.sourceRowId))}>Источник отёла · {dateLabel(event.date)}</button>
            : event.source?.kind === 'manual' && <button type="button" className="text-action" key={event.id} onClick={() => selectAction({ kind: 'history', event })}>История отёла · {dateLabel(event.date)}</button>)}</div>
        </>}
        {data.undatedCalvingCount > 0 && <p>Отёлов без даты: {data.undatedCalvingCount}.</p>}
        {data.selectedPeriodId === 'unassigned' && Object.entries(data.unassignedReasons).map(([reason, count]) => <p key={reason}>{reasons[reason] ?? 'Требуется сверка'} · {count}</p>)}
      </details>
      {notice&&<p className="manual-event-notice" role="status">{notice}</p>}
      <div id="milk-test-history">
        {data.items.length>0?<EventsTable items={data.items.map(item=>item.event)} milk label="Дойки выбранной лактации" onSource={onSource} role={user?.role} onAction={selectAction}/>:<p className="section-note">На этой странице контрольных доек нет.</p>}
      </div>
      {(offset>0||data.total>PAGE_SIZE)&&<div className="pager"><span>{data.items.length?`${offset+1}–${offset+data.items.length} из ${data.total}`:`Всего: ${data.total}`}</span><div><button className="btn-secondary" disabled={!offset} onClick={()=>update(data.selectedPeriodId,Math.max(0,offset-PAGE_SIZE))}>Назад</button><button className="btn-secondary" disabled={offset+PAGE_SIZE>=data.total} onClick={()=>update(data.selectedPeriodId,offset+PAGE_SIZE)}>Далее</button></div></div>}
    </>}
    {action&&<ManualEventDialog key={action.kind+':'+action.event.id} action={action} animal={animal} role={user?.role} onClose={()=>selectAction(null)} onSaved={message=>{selectAction(null);setNotice(message)}}/>}
  </section>
}
