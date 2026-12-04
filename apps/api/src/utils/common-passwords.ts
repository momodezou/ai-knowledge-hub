// Small project-maintained list of obvious long passwords, not a breach corpus.
const commonPasswords = new Set([
  '123456789012345',
  '1234567890123456',
  '12345678901234567890',
  '123456789123456789',
  '0123456789012345',
  'abcdefghijklmnop',
  'abcdefghijklmnopqrstuvwxyz',
  'qwertyuiopasdfghjkl',
  'qwertyuiopqwertyuiop',
  'passwordpassword',
  'password123456789',
  'password1234567890',
  'letmeinletmeinletmein',
  'thisismypassword',
  'correcthorsebatterystaple',
]);

export function isCommonPassword(password: string): boolean {
  const normalized = password.normalize('NFC');
  return commonPasswords.has(normalized.toLowerCase()) || new Set(normalized).size === 1;
}
