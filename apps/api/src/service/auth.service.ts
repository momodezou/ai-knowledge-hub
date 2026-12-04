import { randomUUID } from 'node:crypto';
import { Inject, Provide } from '@midwayjs/core';
import { ApiError } from '../errors/api-error.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { normalizeEmail, type RegistrationInput } from '../utils/auth-validation.js';
import { isCommonPassword } from '../utils/common-passwords.js';
import { RegistrationPasswordHasher } from './registration-password-hasher.js';

function isEmailTarget(target: unknown): boolean {
  return target === 'users_email_key' || (Array.isArray(target) && target.length === 1 && target[0] === 'email');
}

function isDuplicateEmail(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const meta = error.meta;
  if (meta?.modelName !== undefined && meta.modelName !== 'User') {
    return false;
  }
  if (meta?.target !== undefined) {
    return isEmailTarget(meta.target);
  }

  const adapter = meta?.driverAdapterError as {
    cause?: { kind?: string; table?: string; constraint?: { index?: string; fields?: string[] } };
  } | undefined;
  const cause = adapter?.cause;
  return cause?.kind === 'UniqueConstraintViolation' && (cause.table === undefined || cause.table === 'users') &&
    isEmailTarget(cause.constraint?.index ?? cause.constraint?.fields);
}

@Provide()
export class AuthService {
  @Inject()
  prismaProvider!: PrismaProvider;

  @Inject()
  passwordHasher!: RegistrationPasswordHasher;

  async register(input: RegistrationInput) {
    const email = normalizeEmail(input.email);
    const user = this.prismaProvider.client.user;
    if (await user.findUnique({ where: { email }, select: { id: true } })) {
      throw new ApiError('EMAIL_ALREADY_REGISTERED');
    }
    if (isCommonPassword(input.password)) {
      throw new ApiError('VALIDATION_ERROR', [{ field: 'password', reason: 'weak_password' }]);
    }

    const passwordHash = await this.passwordHasher.hash(input.password);
    const now = new Date();
    try {
      return await user.create({
        data: { id: randomUUID(), email, passwordHash, role: 'user', status: 'active', createdAt: now, updatedAt: now },
        select: { id: true, email: true, role: true, status: true, createdAt: true },
      });
    } catch (error) {
      if (isDuplicateEmail(error)) {
        throw new ApiError('EMAIL_ALREADY_REGISTERED');
      }
      throw error;
    }
  }
}
