import { describe, expect, it } from 'vitest'
import { emailError, passwordError } from './auth-validation'

describe('auth form validation', () => {
  it.each(['user+tag@example.invalid', ' USER.Last@example.invalid '])('accepts ASCII mailbox %s', (value) => {
    expect(emailError(value)).toBe('')
  })

  it.each(['用户@example.invalid', 'a..b@example.invalid', 'a@-example.invalid', 'a@localhost', 'a@example.invalid@other.invalid'])(
    'rejects unsupported email %s', (value) => expect(emailError(value)).not.toBe(''),
  )

  it('counts Unicode code points after NFC and retains leading and trailing spaces', () => {
    expect(passwordError('e\u0301'.repeat(14), 15)).not.toBe('')
    expect(passwordError(' ' + 'e\u0301'.repeat(13) + ' ', 15)).toBe('')
    expect(passwordError('📚'.repeat(128), 15)).toBe('')
    expect(passwordError('📚'.repeat(129), 15)).not.toBe('')
    expect(passwordError(' ', 1)).toBe('')
    expect(passwordError('x'.repeat(14) + '\ud800', 15)).not.toBe('')
  })
})
