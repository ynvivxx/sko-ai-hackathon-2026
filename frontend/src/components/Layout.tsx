import { NavLink, useLocation } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import clsx from 'clsx'

const NAV = [
  { to: '/', label: 'Стадо', exact: true },
  { to: '/imports', label: 'Импорт', exact: false },
  { to: '/animals', label: 'Животные', exact: false },
  { to: '/issues', label: 'Проверка данных', exact: false },
  { to: '/events', label: 'События', exact: false },
]

const PAGE_TITLES: Record<string, string> = {
  '/': 'Стадо',
  '/imports': 'Импорт данных',
  '/animals': 'Животные',
  '/issues': 'Проверка данных',
  '/events': 'Ввод событий',
}

function roleLabel(role: string) {
  const map: Record<string, string> = {
    operator: 'Оператор',
    zootechnician: 'Зоотехник',
    veterinarian: 'Ветеринар',
    manager: 'Руководитель',
  }
  return map[role] ?? role
}

export default function Layout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth()
  const location = useLocation()
  const title = PAGE_TITLES[location.pathname] ?? 'BoviD'

  return (
    <div className="flex h-screen overflow-hidden">
      {/* Sidebar */}
      <aside className="flex-none w-[220px] bg-sidebar border-r border-border flex flex-col overflow-y-auto">
        <div className="px-4 py-3 border-b border-border">
          <div className="text-base font-semibold text-text-primary">BoviD</div>
          <div className="text-xs text-text-muted mt-0.5">Цифровой паспорт КРС</div>
        </div>
        <nav className="flex-1 py-2">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.exact}
              className={({ isActive }) =>
                clsx(
                  'flex items-center h-9 px-4 text-sm rounded-none transition-colors',
                  isActive
                    ? 'bg-primary-bg text-primary font-medium'
                    : 'text-text-secondary hover:bg-surface',
                )
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="p-3 border-t border-border text-xs text-text-muted">
          <div className="font-medium text-text-secondary">{user?.username}</div>
          <div>{roleLabel(user?.role ?? '')}</div>
        </div>
      </aside>

      {/* Main */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Topbar */}
        <header className="flex-none h-12 flex items-center justify-between px-6 bg-white border-b border-border">
          <span className="text-[15px] font-semibold text-text-primary leading-5">{title}</span>
          <button
            onClick={() => logout()}
            className="btn-secondary text-xs"
          >
            Выйти
          </button>
        </header>

        {/* Content */}
        <main className="flex-1 overflow-y-auto p-5">
          {children}
        </main>
      </div>
    </div>
  )
}
