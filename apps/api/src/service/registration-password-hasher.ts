import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { ApiError } from '../errors/api-error.js';
import { hashPassword } from '../utils/password-hash.js';

const maxActive = 2;
const maxWaiting = 10;

@Provide()
@Scope(ScopeEnum.Singleton)
export class RegistrationPasswordHasher {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  async hash(password: string): Promise<string> {
    if (this.active < maxActive) {
      this.active += 1;
    } else {
      if (this.waiting.length >= maxWaiting) {
        throw new ApiError('RATE_LIMITED');
      }
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }

    try {
      return await this.derive(password);
    } finally {
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    }
  }

  protected derive(password: string): Promise<string> {
    return hashPassword(password);
  }
}
