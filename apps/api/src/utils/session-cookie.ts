import type { Context } from '@midwayjs/koa';
import { appEnv } from '../config/env.js';

const sessionCookie = 'ak_hub_session';

export function readSessionCookie(ctx: Context): string | undefined {
  return ctx.cookies.get(sessionCookie, { signed: false });
}

export function writeSessionCookie(ctx: Context, token = '', expiresAt = new Date(0)): void {
  ctx.cookies.set(sessionCookie, token, {
    signed: false, httpOnly: true, secure: appEnv.appOrigin.startsWith('https:'), sameSite: 'lax', path: '/', expires: expiresAt,
  });
  // Midway's cookie serializer drops Max-Age=0 and recalculates Expires if given Max-Age.
  // Keep the database's absolute expiry and add the corresponding relative browser lifetime.
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  const header = ctx.res.getHeader('Set-Cookie');
  if (Array.isArray(header)) {
    ctx.set('Set-Cookie', header.map(value => value.startsWith(`${sessionCookie}=`) ? `${value}; Max-Age=${maxAge}` : value));
  }
}
