import { ApiError, type ApiErrorDetail } from '../errors/api-error.js';

const emailLocalPart = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*$/i;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export interface RegistrationInput {
  email: string;
  password: string;
}

function invalidField(field: ApiErrorDetail['field'], reason: ApiErrorDetail['reason']): never {
  throw new ApiError('VALIDATION_ERROR', [{ field, reason }]);
}

export function normalizeEmail(email: unknown): string {
  if (email === undefined) {
    invalidField('email', 'required');
  }
  if (typeof email !== 'string') {
    invalidField('email', 'invalid_type');
  }

  const address = email.trim();
  if (address.length === 0) {
    invalidField('email', 'required');
  }
  if (address.length > 254) {
    invalidField('email', 'too_long');
  }

  const separator = address.indexOf('@');
  if (separator < 1) {
    invalidField('email', 'invalid_format');
  }
  const localPart = address.slice(0, separator);
  if (localPart.length > 64) {
    invalidField('email', 'local_part_too_long');
  }

  const labels = address.slice(separator + 1).split('.');
  const topLevelLabel = labels[labels.length - 1];
  if (
    /[^\x21-\x7e]/.test(address) ||
    !emailLocalPart.test(localPart) ||
    labels.length < 2 ||
    !labels.every(label => domainLabel.test(label)) ||
    !/[a-z]/i.test(topLevelLabel)
  ) {
    invalidField('email', 'invalid_format');
  }
  return address.toLowerCase();
}

export function normalizePassword(password: unknown): string {
  return readPassword(password, 15);
}

function readPassword(password: unknown, minimumLength: number): string {
  if (password === undefined) {
    invalidField('password', 'required');
  }
  if (typeof password !== 'string') {
    invalidField('password', 'invalid_type');
  }
  if (!password.isWellFormed()) {
    invalidField('password', 'invalid_format');
  }

  const normalized = password.normalize('NFC');
  const length = Array.from(normalized).length;
  if (length < minimumLength) {
    invalidField('password', 'too_short');
  }
  if (length > 128) {
    invalidField('password', 'too_long');
  }
  return normalized;
}

export function validateRegistrationInput(input: unknown): RegistrationInput {
  return validateCredentials(input, normalizePassword);
}

export function validateLoginInput(input: unknown): RegistrationInput {
  return validateCredentials(input, password => readPassword(password, 1));
}

function validateCredentials(input: unknown, validatePassword: (password: unknown) => string): RegistrationInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    invalidField('body', 'invalid_type');
  }
  if (Object.keys(input).some(field => field !== 'email' && field !== 'password')) {
    invalidField('body', 'unexpected_fields');
  }

  const fields = input as Record<string, unknown>;
  return {
    email: normalizeEmail(Object.hasOwn(fields, 'email') ? fields.email : undefined),
    password: validatePassword(Object.hasOwn(fields, 'password') ? fields.password : undefined),
  };
}
