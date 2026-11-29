import { Link } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'

export default function RegistryEmptyState() {
  const { user } = useAuth()
  return <section className="panel section-note" role="status">
    <h2>Реестр ещё не загружен</h2>
    {user?.role === 'zootechnician' ? <Link className="btn-primary mt-3" to="/imports">Импортировать Excel</Link>
      : <p>Реестр загружает зоотехник.</p>}
  </section>
}
