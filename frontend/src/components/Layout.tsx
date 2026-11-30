import { Activity, BookOpen, CloudUpload, Droplets, LayoutDashboard, LogOut, Menu, Plus, ShieldAlert, Tag, X } from 'lucide-react'
import { useState } from 'react'
import { NavLink, Link, useLocation } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { eventActionLabel, eventTypesForRole } from '../lib/roles'
import { OPERATOR_ANALYTICS_PATH } from '../lib/operatorAnalytics'

const navigation = [
  { to: '/', label: 'Обзор стада', icon: LayoutDashboard },
  { to: OPERATOR_ANALYTICS_PATH, label: 'На контроле', icon: Activity },
  { to: '/animals', label: 'Паспорта', icon: BookOpen },
  { to: '/milk-restrictions', label: 'Ограничения по молоку', icon: Droplets },
  { to: '/events', label: 'События', icon: Activity },
  { to: '/issues', label: 'Проверка данных', icon: ShieldAlert },
  { to: '/imports', label: 'Импорт Excel', icon: CloudUpload },
]

const roleLabels: Record<string, string> = {
  operator: 'Оператор',
  zootechnician: 'Зоотехник',
  veterinarian: 'Ветеринар',
  manager: 'Руководитель',
}

export function Brand() {
  return <span className="brand">
    <span className="brand-mark"><Tag size={22} aria-hidden="true" /></span>
    <span><strong>BoviID</strong><small>Паспорта КРС</small></span>
  </span>
}

export default function Layout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth()
  const { pathname, search } = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const visibleNavigation = navigation.filter(item => item.to !== OPERATOR_ANALYTICS_PATH || user?.role === 'operator')
  const currentPage = navigation.find(item => item.to === pathname)
  const canAddEvent = eventTypesForRole(user?.role).length > 0
  const params = new URLSearchParams(search)
  const registryContext = new URLSearchParams()
  for (const name of ['as_of', 'import_id']) {
    const value = params.get(name)
    if (value) registryContext.set(name, value)
  }
  const registrySearch = registryContext.toString()

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">К содержанию</a>
    <aside id="app-navigation" className={menuOpen ? 'app-sidebar is-open' : 'app-sidebar'}>
      <Link to={{ pathname: '/', search: registrySearch }} className="sidebar-brand" onClick={() => setMenuOpen(false)} aria-label="BoviID, обзор стада"><Brand /></Link>
      <nav aria-label="Основная навигация">
        {visibleNavigation.map(({ to, label, icon: Icon }) => {
          const keepsRegistryContext = to === '/' || to === '/animals' || to === '/issues' || to === OPERATOR_ANALYTICS_PATH
          return <NavLink key={to} to={{ pathname: to, search: keepsRegistryContext ? registrySearch : '' }} end onClick={() => setMenuOpen(false)}>
            <Icon size={19} strokeWidth={1.8} aria-hidden="true" />{label}
          </NavLink>
        })}
      </nav>
      <div className="sidebar-user">
        <span className="user-avatar" aria-hidden="true">{(roleLabels[user?.role ?? ''] ?? user?.username ?? 'B').slice(0, 1).toUpperCase()}</span>
        <div className="user-name"><strong>{roleLabels[user?.role ?? ''] ?? user?.role}</strong><small>{user?.username}</small></div>
        <button className="icon-button" type="button" onClick={() => void logout()} aria-label="Выйти" title="Выйти"><LogOut size={18} aria-hidden="true" /></button>
      </div>
    </aside>
    <div className="app-body">
      <header className="app-top">
        <div className="top-context">
          <button type="button" className="icon-button mobile-menu" aria-label={menuOpen ? 'Закрыть меню' : 'Открыть меню'} aria-expanded={menuOpen} aria-controls="app-navigation" onClick={() => setMenuOpen(!menuOpen)}>{menuOpen ? <X size={22} /> : <Menu size={22} />}</button>
          <span className="top-workspace">Молочный комплекс</span><span className="top-divider" aria-hidden="true">/</span><span className="top-page">{currentPage?.label ?? 'BoviID'}</span>
        </div>
        {canAddEvent && pathname !== '/events' && pathname !== '/animals' && <Link to="/events" className="btn-secondary top-action" onClick={() => setMenuOpen(false)}><Plus size={17} aria-hidden="true" /><span>{eventActionLabel(user?.role)}</span></Link>}
      </header>
      <main id="main-content" className="app-content" tabIndex={-1}>{children}</main>
    </div>
  </div>
}
