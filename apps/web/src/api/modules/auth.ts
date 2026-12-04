import type { AxiosResponse } from 'axios'
import { http } from '@/api/http'
import type { ApiResponse } from '@/types/http'

export interface PublicUser {
  id: string
  email: string
  role: 'user' | 'admin'
  status: 'active' | 'disabled'
  createdAt: string
}

export interface SessionData {
  user: PublicUser
  csrfToken: string
}

interface Credentials {
  email: string
  password: string
}

export async function register(email: string, password: string): Promise<ApiResponse<PublicUser>> {
  const { data } = await http.post<ApiResponse<PublicUser>, AxiosResponse<ApiResponse<PublicUser>>, Credentials>(
    '/auth/register', { email, password },
  )
  return data
}

export async function login(email: string, password: string): Promise<ApiResponse<SessionData>> {
  const { data } = await http.post<ApiResponse<SessionData>, AxiosResponse<ApiResponse<SessionData>>, Credentials>(
    '/auth/login', { email, password },
  )
  return data
}

export async function getCurrentUser(): Promise<ApiResponse<SessionData>> {
  const { data } = await http.get<ApiResponse<SessionData>>('/auth/me')
  return data
}

export async function logout(): Promise<void> {
  await http.post<void>('/auth/logout')
}
