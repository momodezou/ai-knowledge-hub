import type { Pinia } from 'pinia'
import { createRouter, createWebHistory, type RouterHistory } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import BasicLayout from '@/layouts/BasicLayout.vue'
import AuthView from '@/views/Auth/index.vue'
import KnowledgeBases from '@/views/KnowledgeBases/index.vue'
import { returnToApp } from './return-to-app'

export function createAppRouter(pinia: Pinia, history: RouterHistory = createWebHistory(import.meta.env.BASE_URL)) {
  const router = createRouter({
    history,
    routes: [
      { path: '/', redirect: '/app' },
      { path: '/login', name: 'login', component: AuthView, props: { mode: 'login' }, meta: { guestOnly: true } },
      { path: '/register', name: 'register', component: AuthView, props: { mode: 'register' }, meta: { guestOnly: true } },
      {
        path: '/app', component: BasicLayout, meta: { requiresAuth: true },
        children: [
          { path: '', name: 'home', component: KnowledgeBases },
          { path: 'statistics', name: 'statistics', component: () => import('@/views/Statistics/index.vue') },
          { path: 'forbidden', name: 'forbidden', component: () => import('@/views/Admin/Forbidden.vue') },
          {
            path: 'admin', meta: { requiresAdmin: true },
            component: () => import('@/views/Admin/AdminLayout.vue'),
            children: [
              { path: '', name: 'admin', component: () => import('@/views/Admin/Summary.vue') },
              { path: 'users', name: 'admin-users', component: () => import('@/views/Admin/Users.vue') },
              { path: 'tasks', name: 'admin-tasks', component: () => import('@/views/Admin/FailedTasks.vue') },
              { path: 'audit-logs', name: 'admin-audit-logs', component: () => import('@/views/Admin/AuditLogs.vue') },
            ],
          },
          {
            path: 'knowledge-bases/:knowledgeBaseId/documents', name: 'documents', props: true,
            component: () => import('@/views/Documents/index.vue'),
          },
          {
            path: 'knowledge-bases/:knowledgeBaseId/documents/:documentId', name: 'document-editor', props: true,
            component: () => import('@/views/Documents/Editor.vue'),
          },
          {
            path: 'knowledge-bases/:knowledgeBaseId/conversations/:conversationId?', name: 'conversations', props: true,
            component: () => import('@/views/Conversations/index.vue'),
          },
        ],
      },
      { path: '/:pathMatch(.*)*', redirect: '/app' },
    ],
  })

  router.beforeEach(async (to) => {
    const auth = useAuthStore(pinia)
    await auth.initialize()
    if (auth.status === 'anonymous' && to.meta.requiresAuth) {
      return { name: 'login', query: { redirect: to.fullPath } }
    }
    if (auth.status === 'authenticated' && to.meta.requiresAdmin && auth.user?.role !== 'admin') {
      return { name: 'forbidden' }
    }
    if (auth.status === 'authenticated' && to.meta.guestOnly) {
      return returnToApp(router, to.query.redirect)
    }
  })

  return router
}
