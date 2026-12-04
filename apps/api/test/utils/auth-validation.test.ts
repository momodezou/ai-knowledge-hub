import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { ApiError, type ApiErrorDetail } from '../../src/errors/api-error.js';
import { normalizeEmail, normalizePassword, validateRegistrationInput } from '../../src/utils/auth-validation.js';

function assertInvalid(validate: () => unknown, detail: ApiErrorDetail): void {
  assert.throws(validate, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, 'VALIDATION_ERROR');
    assert.deepEqual(error.details, [detail]);
    return true;
  });
}

describe('normalizeEmail', () => {
  const validAddresses = [
    ['ordinary address', 'reader@example.com', 'reader@example.com'],
    ['surrounding whitespace', '  reader@example.com\t', 'reader@example.com'],
    ['mixed case', 'Reader@Example.COM', 'reader@example.com'],
    ['hyphens', 'first-last@sub-domain.example.com', 'first-last@sub-domain.example.com'],
    ['dots and plus tags for Gmail', 'First.Last+Tag@GMAIL.COM', 'first.last+tag@gmail.com'],
  ];
  for (const [label, email, expected] of validAddresses) {
    it(`accepts ${label}`, () => assert.equal(normalizeEmail(email), expected));
  }

  const maxEmail = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  it('accepts 254 total characters and a 64-character local part', () => {
    assert.equal(maxEmail.length, 254);
    assert.equal(normalizeEmail(maxEmail), maxEmail);
  });

  const invalidAddresses: [string, unknown, ApiErrorDetail['reason']][] = [
    ['a non-string email', 123, 'invalid_type'],
    ['an empty email', '   ', 'required'],
    ['a missing @', 'reader.example.com', 'invalid_format'],
    ['a missing domain', 'reader@', 'invalid_format'],
    ['a second @', 'reader@@example.com', 'invalid_format'],
    ['a non-ASCII local part', 'K@sample.com', 'invalid_format'],
    ['a non-ASCII domain', 'reader@例子.example', 'invalid_format'],
    ['a 255-character email', `${maxEmail}d`, 'too_long'],
    ['a 65-character local part', `${'a'.repeat(65)}@example.com`, 'local_part_too_long'],
    ['consecutive local dots', 'first..last@example.com', 'invalid_format'],
    ['a leading local dot', '.reader@example.com', 'invalid_format'],
    ['a trailing local dot', 'reader.@example.com', 'invalid_format'],
    ['an embedded newline', 'reader\n@example.com', 'invalid_format'],
    ['an empty domain label', 'reader@example..com', 'invalid_format'],
    ['a domain label starting with a hyphen', 'reader@-example.com', 'invalid_format'],
    ['a domain label over 63 characters', `reader@${'a'.repeat(64)}.com`, 'invalid_format'],
    ['an unqualified domain', 'reader@example', 'invalid_format'],
    ['an unbracketed IP address', 'reader@127.0.0.1', 'invalid_format'],
  ];
  for (const [label, email, reason] of invalidAddresses) {
    it(`rejects ${label}`, () => assertInvalid(() => normalizeEmail(email), { field: 'email', reason }));
  }
});

describe('normalizePassword', () => {
  for (const length of [15, 128]) {
    it(`accepts ${length} code points without requiring character classes`, () => {
      const password = 'a'.repeat(length);
      assert.equal(normalizePassword(password), password);
    });
  }

  const invalidPasswords: [string, unknown, ApiErrorDetail['reason']][] = [
    ['14 code points', 'a'.repeat(14), 'too_short'],
    ['129 code points', 'a'.repeat(129), 'too_long'],
    ['a non-string', 123, 'invalid_type'],
    ['an empty string', '', 'too_short'],
    ['a password below the minimum after NFC', 'e\u0301'.repeat(14), 'too_short'],
  ];
  for (const [label, password, reason] of invalidPasswords) {
    it(`rejects ${label}`, () => assertInvalid(() => normalizePassword(password), { field: 'password', reason }));
  }

  it('applies NFC and preserves leading and trailing spaces', () => {
    assert.equal(normalizePassword(` ${'e\u0301'.repeat(13)} `), ` ${'é'.repeat(13)} `);
  });

  it('counts emoji and non-BMP letters as single code points', () => {
    const password = '😀𐐀'.repeat(64);
    assert.equal(normalizePassword(password), password);
    assertInvalid(() => normalizePassword('😀𐐀'.repeat(7)), { field: 'password', reason: 'too_short' });
  });
});

describe('validateRegistrationInput', () => {
  it('returns only the normalized email and password', () => {
    const input = { email: ' Reader@Example.COM ', password: ` ${'e\u0301'.repeat(13)} ` };
    assert.deepEqual(validateRegistrationInput(input), { email: 'reader@example.com', password: ` ${'é'.repeat(13)} ` });
  });

  it('requires both fields to be present on the request object', () => {
    assertInvalid(() => validateRegistrationInput({ password: 'a'.repeat(15) }), { field: 'email', reason: 'required' });
    assertInvalid(() => validateRegistrationInput({ email: 'reader@example.com' }), { field: 'password', reason: 'required' });
    const inheritedEmail = Object.assign(Object.create({ email: 'reader@example.com' }), { password: 'a'.repeat(15) });
    assertInvalid(() => validateRegistrationInput(inheritedEmail), { field: 'email', reason: 'required' });
  });

  it('rejects null, arrays, and scalar request bodies', () => {
    for (const input of [null, [], 'body', 1]) {
      assertInvalid(() => validateRegistrationInput(input), { field: 'body', reason: 'invalid_type' });
    }
  });

  it('rejects extra fields without returning supplied property names', () => {
    const input = { email: 'reader@example.com', password: 'a'.repeat(15), role: 'admin', 'private-input': true };
    assertInvalid(() => validateRegistrationInput(input), { field: 'body', reason: 'unexpected_fields' });
  });
});
