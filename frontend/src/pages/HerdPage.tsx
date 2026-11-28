import { useQuery } from '@tanstack/react-query'
import { BookOpen, CalendarDays, CircleCheck, ClipboardList, CloudUpload, FileWarning, Layers3, Search, ShieldAlert, Truck } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { getHerdSummary } from '../lib/api'
import { dateLabel } from '../lib/presentation'

const numbers = new Intl.NumberFormat('ru-KZ')
const importedAt = new Intl.DateTimeFormat('ru-KZ', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Almaty' })

export default function HerdPage() {
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const [allGroups, setAllGroups] = useState(false)
  const { user } = useAuth()
  const navigate = useNavigate()
  const asOf = params.get('as_of') || undefined
  const query = useQuery({ queryKey: ['herd', asOf], queryFn: () => getHerdSummary({ as_of: asOf }) })
  const summary = query.data
  const counts = summary?.animals

  const animalUrl = (filters: Record<string, string> = {}) => {
    const searchParams = new URLSearchParams(filters)
    const cutoff = summary?.asOfDate ?? asOf
    if (cutoff) searchParams.set('as_of', cutoff)
    if (summary?.importId) searchParams.set('import_id', summary.importId)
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
      <div><h1>Обзор стада</h1><p>{summary?.dataAsOf ? 'Реестр загружен ' + importedAt.format(new Date(summary.dataAsOf)) : 'Состояние стада и история животных'}</p></div>
      <label className="date-control"><CalendarDays size={18} aria-hidden="true" /><span>Дата среза</span><input aria-label="Дата среза" type="date" value={asOf ?? summary?.asOfDate ?? ''} onChange={event => setParams(event.target.value ? { as_of: event.target.value } : {})} /></label>
    </div>

    <section className="herd-hero" aria-labelledby="passport-search-heading">
      <div className="hero-content">
        <span className="hero-label"><ClipboardList size={16} aria-hidden="true" /> Реестр животных</span>
        <h2 id="passport-search-heading">Цифровой паспорт<br />каждой коровы</h2>
        <p>Происхождение, состояние и вся история животного.</p>
        <form className="hero-search" role="search" onSubmit={event => {
          event.preventDefault()
          navigate(animalUrl(search.trim() ? { search: search.trim() } : {}))
        }}>
          <Search size={20} aria-hidden="true" />
          <input aria-label="Кличка, ИНЖ или инвентарный номер" placeholder="Кличка, ИНЖ или инв. номер" value={search} onChange={event => setSearch(event.target.value)} />
          <button type="submit">Найти паспорт</button>
        </form>
      </div>
    </section>

    {query.isLoading && <p className="panel section-note" role="status">Загружаем сводку стада…</p>}
    {query.error && <div className="panel section-note"><p role="alert" className="text-err-text">Не удалось загрузить сводку. {query.error.message}</p><button className="btn-secondary mt-3" onClick={() => void query.refetch()}>Повторить</button></div>}
    {summary && !summary.importId && <section className="panel empty-state">
      <span className="metric-icon green"><CloudUpload size={22} aria-hidden="true" /></span>
      <h2>Реестр ещё не загружен</h2>
      <p>{user?.role === 'zootechnician' ? 'Загрузите книгу Excel, чтобы создать паспорта и увидеть сводку.' : 'Сводка появится после того, как зоотехник загрузит книгу Excel.'}</p>
      <Link className="btn-primary" to="/imports">{user?.role === 'zootechnician' ? 'Загрузить Excel' : 'Открыть импорт'}</Link>
    </section>}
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
          <div className="overview-title"><span className="metric-icon amber"><ShieldAlert size={19} aria-hidden="true" /></span><div><h2>Качество данных</h2><p>Карточки и записи, которые стоит проверить</p></div></div>
          <ul className="quality-list">
            <li><Link to={animalUrl({ incomplete: 'true' })}><span>Не хватает сведений в паспорте</span><strong>{numbers.format(counts.incomplete)}</strong></Link></li>
            <li><Link to={animalUrl({ without_history: 'true' })}><span>Без подтверждённой истории</span><strong>{numbers.format(counts.withoutHistory)}</strong></Link></li>
            <li><Link to={animalUrl({ needs_review: 'true' })}><span>Карточки с замечаниями</span><strong>{numbers.format(counts.needsReview)}</strong></Link></li>
            {counts.unknown > 0 && <li><Link to={animalUrl({ status: 'unknown' })}><span>Статус не определён</span><strong>{numbers.format(counts.unknown)}</strong></Link></li>}
          </ul>
          <div className="quality-footer"><div><strong>{numbers.format(summary.unassignedEvents)}</strong><span> событий без привязки к животному</span></div><Link className="text-action" to="/issues">Открыть проверку</Link></div>
        </section>
      </div>
      <p className="dashboard-note">Состояние на {dateLabel(summary.asOfDate)} · UTC+5. Для прошлых дат статус рассчитан по загруженному реестру и подтверждённым событиям. Категории качества могут пересекаться.</p>
    </>}
  </div>
}
