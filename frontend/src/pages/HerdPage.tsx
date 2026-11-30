import DateInput from '../components/DateInput'
import { useQuery } from '@tanstack/react-query'
import { BookOpen, CalendarDays, CircleCheck, FileWarning, Layers3, Search, ShieldAlert, Truck } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { getHerdSummary } from '../lib/api'
import { dateLabel } from '../lib/presentation'
import RegistryEmptyState from '../components/RegistryEmptyState'
import RequestFeedback from '../components/RequestFeedback'
import { useAuth } from '../contexts/AuthContext'

const numbers = new Intl.NumberFormat('ru-KZ')
const importedAt = new Intl.DateTimeFormat('ru-KZ', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Almaty' })

export default function HerdPage() {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const [allGroups, setAllGroups] = useState(false)
  const navigate = useNavigate()
  const asOf = params.get('as_of') || undefined
  const importId = params.get('import_id') || undefined
  const query = useQuery({ queryKey: ['herd', asOf, importId], queryFn: () => getHerdSummary({ as_of: asOf, import_id: importId }) })
  const summary = query.data
  const counts = summary?.animals

  const animalUrl = (filters: Record<string, string> = {}) => {
    const searchParams = new URLSearchParams(filters)
    const cutoff = user?.role === 'operator' ? asOf : summary?.asOfDate ?? asOf
    const dataset = user?.role === 'operator' ? importId : summary?.importId
    if (cutoff) searchParams.set('as_of', cutoff)
    if (dataset) searchParams.set('import_id', dataset)
    return searchParams.size ? '/animals?' + searchParams : '/animals'
  }

  const groups = [...(summary?.groups ?? [])].sort((first, second) => second.count - first.count)
  const largestGroup = groups[0]?.count || 1
  const cards: { label: string; count?: number; icon: typeof BookOpen; tone: string; filter: Record<string, string> }[] = [
    { label: 'Всего паспортов', count: counts?.total, icon: BookOpen, tone: 'green', filter: {} },
    { label: 'В стаде', count: counts?.active, icon: CircleCheck, tone: 'lime', filter: { status: 'active' } },
    { label: 'Выбыло', count: counts?.exited, icon: Truck, tone: 'sand', filter: { status: 'exited' } },
    { label: 'Неполные паспорта', count: counts?.incomplete, icon: FileWarning, tone: 'amber', filter: { incomplete: 'true' } },
  ]

  return <div className="dashboard">
    <div className="page-heading">
      <h1>Обзор стада</h1>
      <label className="date-control"><CalendarDays size={18} aria-hidden="true" /><span>Дата среза</span><DateInput aria-label="Дата среза" className="" value={asOf ?? summary?.asOfDate ?? ''} onValueChange={date => {
        const next = new URLSearchParams(params)
        if (date) next.set('as_of', date)
        else next.delete('as_of')
        setParams(next)
      }} /></label>
    </div>

    <section className="herd-hero" aria-labelledby="passport-search-heading">
      <div className="hero-content">
        <h2 id="passport-search-heading">Найти животное</h2>
        <form className="hero-search" role="search" onSubmit={event => {
          event.preventDefault()
          navigate(animalUrl(search.trim() ? { search: search.trim() } : {}))
        }}>
          <Search size={20} aria-hidden="true" />
          <input aria-label="Кличка, ИНЖ или инвентарный номер" placeholder="Кличка, ИНЖ или инв. номер" value={search} onChange={event => setSearch(event.target.value)} />
          <button type="submit">Найти</button>
        </form>
      </div>
    </section>

    {query.isLoading && <p className="panel section-note" role="status">Загружаем сводку стада…</p>}
    {query.error && <div className="panel section-note"><RequestFeedback message="Не удалось загрузить сводку." error={query.error} onRetry={() => void query.refetch()} /></div>}
    {summary && !summary.importId && <RegistryEmptyState />}
    {summary?.importId && counts && <>
      <div className="metrics-grid" aria-label="Основные показатели стада">
        {cards.map(({ label, count, icon: Icon, tone, filter }) => <Link className="metric-card" to={animalUrl(filter)} key={label}>
          <span className={'metric-icon ' + tone}><Icon size={20} aria-hidden="true" /></span>
          <strong>{numbers.format(count ?? 0)}</strong>
          <span>{label}</span>
        </Link>)}
      </div>
      <div className="overview-grid">
        <section className="panel overview-panel">
          <div className="overview-title"><span className="metric-icon green"><Layers3 size={19} aria-hidden="true" /></span><div><h2>Численность по группам</h2><p>Все карточки, включая выбывших</p></div></div>
          {groups.length > 0 ? <ul className="group-list">
            {(allGroups ? groups : groups.slice(0, 5)).map(group => <li key={group.name}>
              <Link to={animalUrl({ group: group.name })}><span>{group.name}</span><strong>{numbers.format(group.count)}</strong><span className="group-track" aria-hidden="true"><span style={{ width: (group.count / largestGroup * 100) + '%' }} /></span></Link>
            </li>)}
          </ul> : <p className="section-note">Группы появятся после импорта реестра.</p>}
          {groups.length > 5 && <button className="text-action" type="button" aria-expanded={allGroups} onClick={() => setAllGroups(!allGroups)}>{allGroups ? 'Свернуть список' : 'Все группы (' + groups.length + ')'}</button>}
        </section>
        <section className="panel overview-panel quality-panel">
          <div className="overview-title"><span className="metric-icon amber"><ShieldAlert size={19} aria-hidden="true" /></span><h2>Проверка данных</h2></div>
          <ul className="quality-list">
            <li><Link to={animalUrl({ without_history: 'true' })}><span>Без подтверждённой истории</span><strong>{numbers.format(counts.withoutHistory)}</strong></Link></li>
            <li><Link to={animalUrl({ needs_review: 'true' })}><span>Карточки с замечаниями</span><strong>{numbers.format(counts.needsReview)}</strong></Link></li>
            {counts.unknown > 0 && <li><Link to={animalUrl({ status: 'unknown' })}><span>Статус не определён</span><strong>{numbers.format(counts.unknown)}</strong></Link></li>}
          </ul>
          <div className="quality-footer"><div><strong>{numbers.format(summary.unassignedEvents)}</strong><span> событий без привязки к животному</span></div><Link className="text-action" to="/issues">Открыть проверку</Link></div>
        </section>
      </div>
      <details className="dashboard-note disclosure"><summary>О дате среза</summary>
        {summary.dataAsOf && <p>Реестр загружен {importedAt.format(new Date(summary.dataAsOf))}.</p>}
        <p>Состояние на {dateLabel(summary.asOfDate)} (UTC+5). Для дат до получения реестра используются датированные события. Категории проверки могут пересекаться.</p>
      </details>
    </>}
  </div>
}
