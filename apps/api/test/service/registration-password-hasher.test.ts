import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { ApiError } from '../../src/errors/api-error.js';
import { RegistrationPasswordHasher } from '../../src/service/registration-password-hasher.js';

class ControlledHasher extends RegistrationPasswordHasher {
  readonly started: string[] = [];
  readonly activeTasks = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();

  protected override derive(password: string): Promise<string> {
    this.started.push(password);
    const task = Promise.withResolvers<string>();
    this.activeTasks.set(password, task);
    return task.promise;
  }

  finish(password: string, error?: Error): void {
    const task = this.activeTasks.get(password);
    assert.ok(task);
    this.activeTasks.delete(password);
    if (error) {
      task.reject(error);
    } else {
      task.resolve(`hash-${password}`);
    }
  }
}

describe('RegistrationPasswordHasher', () => {
  it('limits active and queued work, hands off in order, and recovers after a failed hash', async () => {
    const hasher = new ControlledHasher();
    const jobs = Array.from({ length: 12 }, (_, index) => hasher.hash(String(index)));
    const settled = Promise.allSettled(jobs);
    assert.deepEqual(hasher.started, ['0', '1']);
    await assert.rejects(() => hasher.hash('overflow'), (error: unknown) => error instanceof ApiError && error.code === 'RATE_LIMITED');
    const failure = new Error('hash fixture failure');
    hasher.finish('0', failure);
    await assert.rejects(jobs[0], error => error === failure);
    assert.deepEqual(hasher.started, ['0', '1', '2']);

    for (let index = 1; index < jobs.length; index += 1) {
      assert.ok(hasher.activeTasks.size <= 2);
      hasher.finish(String(index));
      assert.equal(await jobs[index], `hash-${index}`);
    }
    assert.deepEqual(hasher.started, Array.from({ length: 12 }, (_, index) => String(index)));
    assert.equal((await settled).filter(result => result.status === 'fulfilled').length, 11);

    const next = hasher.hash('after-drain');
    assert.equal(hasher.activeTasks.size, 1);
    hasher.finish('after-drain');
    assert.equal(await next, 'hash-after-drain');
  });

  it('releases a slot after a synchronous failure with no requests waiting', async () => {
    const failure = new Error('sync hash fixture failure');
    class FailsOnce extends ControlledHasher {
      protected override derive(password: string): Promise<string> {
        if (password === 'failure') {
          throw failure;
        }
        return super.derive(password);
      }
    }
    const hasher = new FailsOnce();
    await assert.rejects(() => hasher.hash('failure'), error => error === failure);
    const first = hasher.hash('first');
    const second = hasher.hash('second');
    assert.deepEqual(hasher.started, ['first', 'second']);
    hasher.finish('first');
    hasher.finish('second');
    await Promise.all([first, second]);
  });
});
