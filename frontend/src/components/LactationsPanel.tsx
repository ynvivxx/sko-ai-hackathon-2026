import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { getLactations } from '../lib/api'
import { dateLabel, type AnimalChoice } from '../lib/presentation'
import { useAuth } from '../contexts/AuthContext'
import DataNotice from './DataNotice'
import { EventsTable } from './PassportEventSection'
import ManualEventDialog, { type ManualEventAction } from './ManualEventDialog'

const PAGE_SIZE=30
const number=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2})
const value=(n:number|null)=>n===null?'Нет достоверных измерений':number.format(n)
const reasons: Record<string,string>={TEST_DATE_UNKNOWN:'Дата дойки отсутствует или некорректна',NO_RECORDED_CALVING:'До дойки нет зарегистрированного отёла',INVALID_DIM:'DIM некорректен',DIM_MISMATCH:'DIM не совпадает с датой отёла'}
const warnings: Record<string,string>={LACTATION_NUMBER_UNCONFIRMED:'Номер лактации отсутствует или противоречив: период показан по дате отёла.',REPEATED_LACTATION_NUMBER:'Такой номер встречается у нескольких периодов. Периоды по разным датам не объединены.',DUPLICATE_TEST_DATE:'На одну дату есть несколько доек. Эти значения исключены из среднего и максимума до уточнения.'}

export default function LactationsPanel({animal,importId,asOf,onSource}:{animal:AnimalChoice;importId?:string;asOf?:string;onSource:(id:string)=>void}) {
  const {user}=useAuth()
  const [params,setParams]=useSearchParams()
  const [action,setAction]=useState<ManualEventAction|null>(null)
  const [notice,setNotice]=useState('')
  const period=params.get('lactation')||undefined
  const rawOffset=Number(params.get('lactation_offset'))
  const offset=Number.isSafeInteger(rawOffset)&&rawOffset>0?rawOffset:0
  const query=useQuery({queryKey:['animal-events',animal.id,'lactations',importId,asOf,period,offset],
    queryFn:()=>getLactations(animal.id,{import_id:importId,as_of:asOf,period_id:period,limit:PAGE_SIZE,offset})})
  const data=query.data
  const selected=data?.periods.find(p=>p.id===data.selectedPeriodId)
  function update(nextPeriod?:string,nextOffset=0) {
    const next=new URLSearchParams(params)
    if(nextPeriod) next.set('lactation',nextPeriod);else next.delete('lactation')
    if(nextOffset) next.set('lactation_offset',String(nextOffset));else next.delete('lactation_offset')
    setParams(next)
  }
  return <section className="panel">
    <div className="panel-heading"><div><h2>Удои по лактациям</h2><p className="text-sm text-text-secondary">Периоды по зарегистрированным отёлам · на {dateLabel(data?.asOfDate??asOf)}</p></div></div>
    {query.isPending&&<p className="section-note" role="status">Загрузка лактаций…</p>}
    {query.error&&<div className="section-note"><p role="alert">Не удалось загрузить лактации. {query.error.message}</p><button className="btn-secondary" onClick={()=>void query.refetch()}>Повторить</button> <button className="btn-secondary" onClick={()=>update()}>Сбросить выбор периода</button></div>}
    {data&&<>
      <div className="section-note space-y-3">
        <p className="text-sm text-text-secondary">Контрольных доек: {data.testCount} · распределено: {data.assignedCount} · требуют проверки: {data.unassignedCount}.</p>
        <label className="block"><span className="label">Лактация / период</span><select className="select" aria-label="Лактация / период" value={data.selectedPeriodId} onChange={e=>update(e.target.value)}>
          {data.periods.map(p=><option key={p.id} value={p.id}>{p.number===null?'Номер не уточнён':'Лактация № '+p.number} · отёл {dateLabel(p.startDate)} · доек {p.testCount}</option>)}
          <option value="unassigned">Без однозначной лактации · {data.unassignedCount}</option>
        </select></label>
        {selected&&<>
          <dl className="profile-fields" style={{padding:0}}>
            <div><dt>Начало по отёлу</dt><dd>{dateLabel(selected.startDate)}</dd></div>
            <div><dt>Следующий зарегистрированный отёл</dt><dd>{selected.nextCalvingDate?dateLabel(selected.nextCalvingDate):'В выбранном срезе нет'}</dd></div>
            <div><dt>Достоверных числовых измерений</dt><dd>{selected.validMeasurementCount} из {selected.testCount}</dd></div>
            <div><dt>Среднее по контрольным дойкам, кг</dt><dd>{value(selected.averageMilkKg)}</dd></div>
            <div><dt>Максимум контрольных доек, кг</dt><dd>{value(selected.maxMilkKg)}</dd></div>
            <div><dt>Даты контрольных доек</dt><dd>{selected.firstTestDate?dateLabel(selected.firstTestDate)+' — '+dateLabel(selected.lastTestDate):'Нет записей'}</dd></div>
          </dl>
          <p className="text-xs text-text-secondary">Это показатели отдельных контрольных доек, не суммарное производство молока за лактацию. Дата сухостоя не вычисляется из следующего отёла. Исключено из расчёта: {selected.excludedMetricCount}.</p>
          <div className="flex gap-3 flex-wrap">{selected.calvingEvents.map(event=>event.source?.sourceRowId!=null?<button className="text-action" key={event.id} onClick={()=>onSource(String(event.source!.sourceRowId))}>Источник отёла · {dateLabel(event.date)}</button>:<button className="text-action" key={event.id} onClick={()=>setAction({kind:'history',event})}>Запись отёла · {dateLabel(event.date)}</button>)}</div>
        </>}
      </div>
      {!!selected?.warnings.length&&<DataNotice guidance={{title:'Период требует уточнения',meaning:selected.warnings.map(code=>warnings[code]??code).join(' '),next:'Сверьте исходные отёлы и дойки. Ошибку ручного события исправьте в его истории; данные Excel уточните в первоисточнике и повторите импорт. Не подставляйте номер лактации наугад.',owner:'Зоотехник',level:'review'}} />}
      {data.undatedCalvingCount>0&&<DataNotice guidance={{title:`Отёлов без даты: ${data.undatedCalvingCount}`,meaning:'Они не задают границы периодов; полноту истории лактаций подтвердить нельзя.',next:'Уточните даты по исходным записям в разделе «Воспроизводство».',owner:'Зоотехник',level:'review'}} />}
      {data.selectedPeriodId==='unassigned'&&<DataNotice guidance={{title:'Эти дойки нельзя однозначно отнести к лактации',meaning:Object.entries(data.unassignedReasons).map(([reason,count])=>(reasons[reason]??reason)+': '+count).join('; ')||'Нет записей для распределения.',next:'Сверьте дату дойки, DIM и отёл в исходных записях. DIM служит проверкой, а не основанием для выдуманного отёла.',owner:'Зоотехник; показатели доек уточняет оператор',level:data.total?'review':'info'}} />}
      {notice&&<p className="manual-event-notice" role="status">{notice}</p>}
      {data.items.length>0?<EventsTable items={data.items.map(item=>item.event)} milk label="Дойки выбранной лактации" onSource={onSource} role={user?.role} onAction={setAction}/>:<p className="section-note">На этой странице контрольных доек нет.</p>}
      {(offset>0||data.total>PAGE_SIZE)&&<div className="pager"><span>{data.items.length?`${offset+1}–${offset+data.items.length} из ${data.total}`:`Всего: ${data.total}`}</span><div><button className="btn-secondary" disabled={!offset} onClick={()=>update(data.selectedPeriodId,Math.max(0,offset-PAGE_SIZE))}>Назад</button><button className="btn-secondary" disabled={offset+PAGE_SIZE>=data.total} onClick={()=>update(data.selectedPeriodId,offset+PAGE_SIZE)}>Далее</button></div></div>}
    </>}
    {action&&<ManualEventDialog key={action.kind+':'+action.event.id} action={action} animal={animal} role={user?.role} onClose={()=>setAction(null)} onSaved={message=>{setAction(null);setNotice(message)}}/>}
  </section>
}
