import { Activity, BookOpen, CloudUpload, Droplets, LayoutDashboard, LogOut, Menu, Plus, ShieldAlert, Tag, X } from 'lucide-react'
import { useState } from 'react'
import { NavLink, Link, useLocation } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { eventTypesForRole } from '../lib/roles'

const navigation = [
  { to: '/', label: 'Обзор стада', icon: LayoutDashboard },
  { to: '/animals', label: 'Паспорта', icon: BookOpen },
  { to: '/milk-restrictions', label: 'Ограничения по молоку', icon: Droplets },
  { to: '/events', label: 'События', icon: Activity },
  { to: '/issues', label: 'Качество данных', icon: ShieldAlert },
  { to: '/imports', label: 'Импорт Excel', icon: CloudUpload },
]

const roleLabels: Record<string, string> = {
  operator: 'Оператор',
  zootechnician: 'Зоотехник',
  veterinarian: 'Ветеринар',
  manager: 'Руководитель',
}

const roleGuidance: Record<string, string> = {
  operator: 'Оператор: проверьте ограничения по молоку перед работой; записи доек добавляйте в «Событиях». Уточнение лечения выполняет ветврач.',
  veterinarian: 'Ветврач: найдите животное в «Паспортах», откройте «Здоровье» и уточните лечение и ограничения. Исправление идентификации выполняет зоотехник.',
  zootechnician: 'Зоотехник: в паспорте можно уточнить сведения и источники. Перемещения и воспроизводство записывайте событиями; неоднозначные привязки разбирайте в «Качестве данных».',
  manager: 'Руководитель: показатели обзора открывают списки животных на ту же дату. В паспорте доступны история и основания; внесение данных выполняют ответственные специалисты.',
}

export function Brand() {
  return <span className="brand">
    <span className="brand-mark"><Tag size={22} aria-hidden="true" /></span>
    <span><strong>BoviID</strong><small>Паспорта КРС</small></span>
  </span>
}

export default function Layout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth()
  const { pathname } = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const currentPage = navigation.find(item => item.to === pathname)
  const canAddEvent = eventTypesForRole(user?.role).length > 0

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">К содержанию</a>
    <aside id="app-navigation" className={menuOpen ? 'app-sidebar is-open' : 'app-sidebar'}>
      <Link to="/" className="sidebar-brand" onClick={() => setMenuOpen(false)} aria-label="BoviID, обзор стада"><Brand /></Link>
      <nav aria-label="Основная навигация">
        {navigation.map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} end onClick={() => setMenuOpen(false)}><Icon size={19} strokeWidth={1.8} aria-hidden="true" />{label}</NavLink>)}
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
        {canAddEvent && pathname !== '/events' && pathname !== '/animals' && <Link to="/events" className="btn-secondary top-action" onClick={() => setMenuOpen(false)}><Plus size={17} aria-hidden="true" /><span>Добавить событие</span></Link>}
      </header>
      <main id="main-content" className="app-content" tabIndex={-1}>{pathname === '/' && <p className="panel p-3 mb-4 text-sm text-text-secondary">{roleGuidance[user?.role ?? '']}</p>}{children}</main>
    </div>
  </div>
}
