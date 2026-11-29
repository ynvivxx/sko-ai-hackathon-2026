import { Link } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'

export default function RegistryEmptyState() {
  const { user } = useAuth()
  return <section className="panel section-note" role="status">
    <h2>Общий реестр ещё не загружен</h2>
    <p>Зоотехник один раз загружает книгу Excel на общий сервер. После активации реестр доступен всем четырём ролям; каждому сотруднику отдельно импортировать файл не нужно.</p>
    {user?.role === 'zootechnician' ? <Link className="btn-primary mt-3" to="/imports">Импортировать Excel</Link>
      : <p className="mt-3">Обратитесь к зоотехнику и проверьте, что вы открыли тот же адрес сервера. Независимые локальные установки используют разные базы.</p>}
  </section>
}
