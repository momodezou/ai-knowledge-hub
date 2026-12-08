import { randomUUID } from 'node:crypto';
import { Inject, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { checkCsrfToken, createSessionToken, sessionTokenHash } from '../utils/session-token.js';

export const publicUserSelect = { id: true, email: true, role: true, status: true, createdAt: true } as const;
type PublicUser = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;

export interface AuthenticatedSession {
  id: string;
  user: PublicUser;
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class SessionService {
  @Inject()
  prismaProvider!: PrismaProvider;

  async start(userId: string, verifiedHash: string, previousToken?: string) {
    const token = createSessionToken();
    const previousHash = sessionTokenHash(previousToken);
    return this.prismaProvider.client.$transaction(async tx => {
      const [user] = await tx.$queryRaw<PublicUser[]>`
        SELECT id, email, role::text, status::text, created_at AS "createdAt" FROM users
        WHERE id = ${userId}::uuid AND status = 'active' AND password_hash = ${verifiedHash}
        FOR UPDATE
      `;
      if (!user) {
        throw new ApiError('INVALID_CREDENTIALS');
      }
      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + appEnv.sessionTtlSeconds * 1000);

      if (previousHash) {
        await tx.session.updateMany({
          where: { tokenHash: previousHash, revokedAt: null, expiresAt: { gt: createdAt }, user: { status: 'active' } },
          data: { revokedAt: createdAt },
        });
      }
      const { id } = await tx.session.create({
        data: { id: randomUUID(), userId, tokenHash: sessionTokenHash(token)!, createdAt, expiresAt, revokedAt: null },
        select: { id: true },
      });
      return { id, user, token, expiresAt };
    });
  }

  async authenticate(token: string | undefined): Promise<AuthenticatedSession | undefined> {
    const session = await this.findUnexpiredSession(token);
    if (session?.user.status === 'active') {
      return { id: session.id, user: session.user };
    }
  }

  async disableAccount(userId: string): Promise<boolean> {
    return this.prismaProvider.client.$transaction(async tx => {
      // Share the row lock with start(), so disablement either revokes the new session or blocks its creation.
      const [user] = await tx.$queryRaw<Array<{ status: PublicUser['status'] }>>`
        SELECT status::text FROM users WHERE id = ${userId}::uuid FOR UPDATE
      `;
      if (!user) {
        return false;
      }
      await this.disableLockedAccount(tx, userId, user.status);
      return true;
    });
  }

  // The caller must hold the user row lock shared with start().
  async disableLockedAccount(tx: Prisma.TransactionClient, userId: string, status: PublicUser['status']) {
    const now = new Date();
    if (status !== 'disabled') await tx.user.update({ where: { id: userId }, data: { status: 'disabled', updatedAt: now } });
    await this.revokeAccountSessions(tx, userId, now);
  }

  async revokeAccountSessions(tx: Prisma.TransactionClient, userId: string, now = new Date()) {
    await tx.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
  }

  async logout(token: string | undefined, csrfToken: string): Promise<void> {
    const session = await this.findUnexpiredSession(token);
    if (!session) {
      return;
    }
    const disabled = session.user.status === 'disabled';
    if (!disabled) {
      checkCsrfToken(session.id, csrfToken);
    }
    const now = new Date();
    await this.prismaProvider.client.session.updateMany({
      where: {
        id: session.id, userId: session.user.id, revokedAt: null, expiresAt: { gt: now },
        ...(disabled ? { user: { status: 'disabled' } } : {}),
      },
      data: { revokedAt: now },
    });
  }

  private async findUnexpiredSession(token: string | undefined) {
    const tokenHash = sessionTokenHash(token);
    if (!tokenHash) {
      return undefined;
    }
    const session = await this.prismaProvider.client.session.findUnique({
      where: { tokenHash },
      select: { id: true, expiresAt: true, revokedAt: true, user: { select: publicUserSelect } },
    });
    if (!session?.user || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
      return undefined;
    }
    return session;
  }
}
