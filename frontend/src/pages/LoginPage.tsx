import { useState } from 'react'
import { LockKeyhole } from 'lucide-react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { loginDestination } from '../lib/loginDestination'
import { Brand } from '../components/Layout'
import { useAuth } from '../contexts/AuthContext'
import { ApiError, NetworkError } from '../lib/api'

export default function LoginPage() {
  const { user, login } = useAuth()
  const [params] = useSearchParams()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  if (user) return <Navigate to={loginDestination(params.get('next'))} replace />

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setLoading(true)
    try {
      await login(username, password)
    } catch (err) {
      if (err instanceof ApiError) setError(err.status === 401 ? 'Неверный логин или пароль' : err.message)
      else if (err instanceof NetworkError) setError('Сервер недоступен. Проверьте подключение и повторите попытку.')
      else setError('Ошибка входа')
    } finally {
      setLoading(false)
    }
  }

  return <main className="login-page">
    <div className="login-cover" aria-hidden="true"></div>
    <div className="login-content">
      <Brand />
      <div className="login-card">
        <div className="metric-icon green"><LockKeyhole size={21} aria-hidden="true" /></div>
        <h1>Вход в BoviID</h1>
        <p>Войдите, чтобы открыть реестр и паспорта животных.</p>
        <p className="text-sm text-slate-600">Учётную запись выдаёт администратор. При локальном запуске данные входа указаны в терминале сервера: start.bat сохраняет их в частный файл рядом с базой, demo.py выводит при запуске.</p>
        <form onSubmit={submit}>
          <label><span className="label">Логин</span><input className="input" value={username} onChange={event => setUsername(event.target.value)} autoComplete="username" required /></label>
          <label><span className="label">Пароль</span><input className="input" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required /></label>
          {error && <p role="alert" className="login-error">{error}</p>}
          <button className="btn-primary" disabled={loading}>{loading ? 'Вход…' : 'Войти'}</button>
        </form>
      </div>
    </div>
  </main>
}
