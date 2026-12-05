import { Inject, Logger, Provide } from '@midwayjs/core';
import type { ILogger } from '@midwayjs/logger';
import { ApiError } from '../errors/api-error.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import type { RegistrationInput } from '../utils/auth-validation.js';
import { verifyPassword } from '../utils/password-hash.js';
import { LoginRateLimiter } from './login-rate-limiter.js';
import { SessionService } from './session.service.js';

// A fixed, real Argon2id PHC generated for a public synthetic value. It is never an account credential.
const dummyHash = '$argon2id$v=19$m=19456,t=2,p=1$d3d3d3d3d3d3d3d3d3d3dw$fswAeTObn5BdFOJFJhXoxeYZgkomib8pFyEHFjOHqZs';

@Provide()
export class LoginService {
  @Inject()
  prismaProvider!: PrismaProvider;

  @Inject()
  limiter!: LoginRateLimiter;

  @Inject()
  sessionService!: SessionService;

  @Logger()
  logger?: Pick<ILogger, 'warn'>;

  async login({ email, password }: RegistrationInput, clientIp: string, previousToken?: string) {
    const attempt = await this.limiter.reserve(email, clientIp);
    let user;
    let verified;
    let operation: 'account_lookup' | 'password_verification' = 'account_lookup';
    try {
      user = await this.prismaProvider.client.user.findUnique({
        where: { email }, select: { id: true, status: true, passwordHash: true },
      });
      operation = 'password_verification';
      verified = await this.verify(password, user?.passwordHash ?? dummyHash);
    } catch (error) {
      this.logger?.warn('Login operation failed %j', { operation, category: 'primary_failure' });
      try {
        await this.limiter.release(attempt);
      } catch {
        // The limiter logs the release failure with its own operation and category.
      }
      throw error;
    }
    if (!user || !verified || user.status !== 'active') {
      throw new ApiError('INVALID_CREDENTIALS');
    }
    await this.limiter.release(attempt);
    return this.sessionService.start(user.id, user.passwordHash, previousToken);
  }

  protected verify(password: string, hash: string): Promise<boolean> {
    return verifyPassword(password, hash);
  }
}
