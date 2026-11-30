import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import Layout from './components/Layout'
import LoginPage from './pages/LoginPage'
import ImportPage from './pages/ImportPage'
import AnimalsPage from './pages/AnimalsPage'
import IssuesPage from './pages/IssuesPage'
import EventsPage from './pages/EventsPage'
import HerdPage from './pages/HerdPage'
import MilkRestrictionsPage from './pages/MilkRestrictionsPage'
import OperatorAnalyticsPage from './pages/OperatorAnalyticsPage'
import { OPERATOR_ANALYTICS_PATH } from './lib/operatorAnalytics'

function ProtectedRoutes() {
  const { user, checking } = useAuth()
  const location = useLocation()
  if (checking) {
    return (
      <div className="flex items-center justify-center h-screen bg-surface text-text-secondary text-sm">
        Загрузка…
      </div>
    )
  }
  if (!user) return <Navigate to={'/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash)} replace />
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<HerdPage />} />
        <Route path="/imports" element={<ImportPage />} />
        <Route path="/animals" element={<AnimalsPage />} />
        <Route path="/milk-restrictions" element={<MilkRestrictionsPage />} />
        <Route path={OPERATOR_ANALYTICS_PATH} element={user.role === 'operator' ? <OperatorAnalyticsPage /> : <Navigate to="/" replace />} />
        <Route path="/issues" element={<IssuesPage />} />
        <Route path="/events" element={<EventsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/*" element={<ProtectedRoutes />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}
