import type { Router } from 'vue-router'

export function returnToApp(router: Router, redirect: unknown): string {
  if (typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//') && !redirect.includes('\\')) {
    const target = router.resolve(redirect)
    if (target.meta.requiresAuth) return target.fullPath
  }
  return '/app'
}
