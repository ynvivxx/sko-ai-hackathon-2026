import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { getHerdSummary } from '../lib/api'
import { dateLabel } from '../lib/presentation'

export default function HerdPage() {
  const [params, setParams] = useSearchParams()
  const asOf = params.get('as_of') || undefined
  const query = useQuery({ queryKey: ['herd', asOf], queryFn: () => getHerdSummary({as_of: asOf}) })
  const summary = query.data
  const animalUrl = (filter: Record<string, string> = {}) => `/animals?${new URLSearchParams({as_of: summary!.asOfDate, import_id: summary!.importId!, ...filter})}`
  return <div className="max-w-[1360px] space-y-4">
    <section className="panel p-4 flex flex-wrap justify-between items-center gap-4">
      <div><h1>Стадо</h1><p className="text-xs text-text-secondary mt-1">Состояние по загруженному реестру и подтверждённым событиям до даты среза.</p></div>
      <label className="text-xs text-text-secondary">Дата среза · UTC+5<input aria-label="Дата среза" type="date" className="input mt-1" value={asOf ?? summary?.asOfDate ?? ''} onChange={e => setParams(e.target.value ? {as_of:e.target.value} : {})} /></label>
    </section>
    {query.isLoading && <p className="text-text-muted">Расчёт сводки…</p>}
    {query.error && <div className="panel p-4"><p role="alert" className="text-err-text">Не удалось загрузить сводку: {query.error.message}</p><button className="btn-secondary mt-3" onClick={() => query.refetch()}>Повторить</button></div>}
    {summary && !summary.importId && <div className="panel p-6"><h2>Реестр ещё не загружен</h2><p className="mt-2 text-text-secondary">После импорта здесь появятся численность, группы и полнота карточек.</p><Link className="btn-secondary mt-3" to="/imports">Открыть импорт</Link></div>}
    {summary?.importId && <>
      <div className="text-xs text-text-secondary">Срез: {dateLabel(summary.asOfDate)} · UTC+5. Импорт: {summary.dataAsOf ? new Date(summary.dataAsOf).toLocaleString('ru-RU', {timeZone:'Asia/Almaty'}) : '—'}. Статусы реестра служат исходной точкой; точный исторический снимок реестра не восстанавливается.</div>
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">{[
        ['Всего карточек', summary.animals.total, {}],
        ['В стаде', summary.animals.active, {status:'active'}],
        ['Выбыло', summary.animals.exited, {status:'exited'}],
        ['Статус не определён', summary.animals.unknown, {status:'unknown'}],
      ].map(([label, count, filter]) => <Link key={String(label)} to={animalUrl(filter as Record<string,string>)} className="panel p-4 hover:border-primary"><div className="mono text-xl font-semibold">{Number(count).toLocaleString('ru-RU')}</div><div className="text-xs text-text-secondary mt-1">{String(label)}</div></Link>)}</div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <section className="panel overflow-hidden"><div className="p-4 border-b border-border"><h2>Численность по группам</h2><p className="text-xs text-text-secondary mt-1">Все карточки, включая выбывших. Сумма равна общему числу карточек.</p></div><table className="tbl"><thead><tr><th>Группа на дату среза</th><th className="text-right">Животных</th></tr></thead><tbody>{summary.groups.map(g => <tr key={g.name}><td><Link className="text-primary hover:underline" to={animalUrl({group:g.name})}>{g.name}</Link></td><td className="mono text-right">{g.count.toLocaleString('ru-RU')}</td></tr>)}</tbody></table></section>
        <section className="panel p-4 space-y-4"><h2>Полнота и проверка данных</h2>{[
          ['Неполные реквизиты реестра', summary.animals.incomplete, 'incomplete', 'Пропущены ИНЖ, номер, родители или исходная группа.'],
          ['Без подтверждённых событий до среза', summary.animals.withoutHistory, 'without_history', 'Не означает, что событий не было: часть записей может ждать сопоставления.'],
          ['Карточки с открытыми замечаниями', summary.animals.needsReview, 'needs_review', 'Уникальные животные с замечаниями, уже связанными с карточкой.'],
        ].map(([label,count,key,description]) => <div key={String(key)} className="border-b border-border pb-3"><Link className="flex justify-between gap-3 text-primary hover:underline" to={animalUrl({[String(key)]:'true'})}><span>{String(label)}</span><span className="mono font-semibold">{Number(count).toLocaleString('ru-RU')}</span></Link><p className="text-xs text-text-secondary mt-1">{String(description)}</p></div>)}<p className="text-xs text-text-secondary">Эти категории пересекаются — складывать их нельзя. Полнота реквизитов и замечания оцениваются по текущим сведениям импорта.</p><div className="bg-surface border border-border rounded p-3"><div className="font-medium">Отдельно: {summary.unassignedEvents.toLocaleString('ru-RU')} событий без подтверждённого животного</div><p className="text-xs text-text-secondary mt-1">Они не прибавляются к числу карточек с замечаниями: принадлежность ещё не установлена.</p><Link className="text-primary text-sm underline mt-2 inline-block" to="/issues">Разобрать причины</Link></div></section>
      </div>
    </>}
  </div>
}
