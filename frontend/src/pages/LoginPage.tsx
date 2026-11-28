import { useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { ApiError, NetworkError } from '../lib/api'
import { Navigate } from 'react-router-dom'

export default function LoginPage() {
  const { user, login } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  if (user) return <Navigate to="/" replace />

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setLoading(true)
    try {
      await login(username, password)
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.status === 401 ? 'Неверный логин или пароль' : err.message)
      } else if (err instanceof NetworkError) {
        setError('Сервер недоступен. Убедитесь, что backend запущен.')
      } else {
        setError('Ошибка входа')
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-surface flex items-center justify-center">
      <div className="bg-white border border-border rounded-[6px] w-80 p-8">
        <h1 className="text-center mb-6">BoviD</h1>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div>
            <label className="label">Логин</label>
            <input
              className="input"
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              autoComplete="username"
              required
            />
          </div>
          <div>
            <label className="label">Пароль</label>
            <input
              className="input"
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </div>
          {error && (
            <div className="text-xs text-err-text bg-err-bg border border-err-border rounded px-2 py-1.5">
              {error}
            </div>
          )}
          <button type="submit" className="btn-primary justify-center" disabled={loading}>
            {loading ? 'Вход…' : 'Войти'}
          </button>
        </form>
      </div>
    </div>
  )
}
