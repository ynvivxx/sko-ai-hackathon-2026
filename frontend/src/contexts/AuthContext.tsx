import React, { createContext, useContext, useEffect, useState } from 'react'
import { getToken, setToken, clearToken } from '../lib/auth'
import { login as apiLogin, logout as apiLogout, getMe, ApiError, type User } from '../lib/api'
import { useQueryClient } from '@tanstack/react-query'

interface AuthCtx {
  user: User | null
  checking: boolean
  login: (username: string, password: string) => Promise<void>
  logout: () => Promise<void>
}

const Ctx = createContext<AuthCtx | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient()
  const [user, setUser] = useState<User | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    const expireSession = () => {
      setUser(null)
      queryClient.clear()
    }
    window.addEventListener('bovid:session-expired', expireSession)
    return () => window.removeEventListener('bovid:session-expired', expireSession)
  }, [queryClient])

  useEffect(() => {
    let active = true
    if (!getToken()) { setChecking(false); return }
    getMe()
      .then(result => { if (active) setUser(result) })
      .catch(err => {
        if (active && err instanceof ApiError && err.status === 401) {
          clearToken()
          setUser(null)
        }
      })
      .finally(() => { if (active) setChecking(false) })
    return () => { active = false }
  }, [])

  const login = async (username: string, password: string) => {
    const { token, user } = await apiLogin(username, password)
    setToken(token)
    setUser(user)
  }

  const logout = async () => {
    try { await apiLogout() } catch { /* ignore */ }
    clearToken()
    setUser(null)
    queryClient.clear()
  }

  return <Ctx.Provider value={{ user, checking, login, logout }}>{children}</Ctx.Provider>
}

export function useAuth() {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
