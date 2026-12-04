import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';
import { check } from './development-db.js';

export class RegistrationFixtures {
  private readonly ownedIds = new Set<string>();
  private readonly activeRequests = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly emails: string[]) {}

  get emailFilter() {
    return { email: { in: this.emails, mode: 'insensitive' as const } };
  }

  owns(id: unknown): boolean {
    return typeof id === 'string' && this.ownedIds.has(id);
  }

  runRequest<T>(next: () => Promise<T>): Promise<T> {
    check(!this.closed, 'Registration fixture requests have already been closed');
    const work = Promise.resolve().then(next);
    this.activeRequests.add(work);
    const remove = () => { this.activeRequests.delete(work); };
    void work.then(remove, remove);
    return work;
  }

  async recordCreate<T extends { id?: string }>(email: string, create: () => PromiseLike<T>): Promise<T> {
    check(this.emails.includes(email), 'Registration attempted to create a user outside the fixture emails');
    const user = await create();
    check(typeof user.id === 'string', 'Successful registration create did not return a user ID for cleanup');
    this.ownedIds.add(user.id);
    return user;
  }

  async clean(client: DatabaseClient, reportDeletionFailure: () => void) {
    this.closed = true;
    await Promise.allSettled(this.activeRequests);

    const ids = [...this.ownedIds];
    const users = { id: { in: ids } };
    const sessions = { userId: { in: ids } };
    let deletedUsers = 0;
    let deletedSessions = 0;
    if (ids.length > 0) {
      try {
        const [deletedSessionRows, deletedUserRows] = await client.$transaction([
          client.session.deleteMany({ where: sessions }),
          client.user.deleteMany({ where: users }),
        ]);
        deletedUsers = deletedUserRows.count;
        deletedSessions = deletedSessionRows.count;
      } catch {
        reportDeletionFailure();
      }
    }

    const [remainingUsers, remainingSessions, suspectedUsers] = await client.$transaction([
      client.user.count({ where: users }),
      client.session.count({ where: sessions }),
      client.user.count({ where: { ...this.emailFilter, id: { notIn: ids } } }),
    ]);
    return { trackedUsers: ids.length, deletedUsers, deletedSessions, remainingUsers, remainingSessions, suspectedUsers };
  }
}
