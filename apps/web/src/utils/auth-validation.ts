const localPartPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export function emailError(value: string): string {
  const email = value.trim()
  if (!email) return '请输入邮箱'
  if (email.length > 254) return '邮箱最多 254 个字符'

  const [local = '', domain = '', extra] = email.split('@')
  if (local.length > 64) return '邮箱 @ 前的部分最多 64 个字符'

  const labels = domain.split('.')
  if (extra !== undefined || /[^\x21-\x7e]/.test(email) || !localPartPattern.test(local)
    || labels.length < 2 || !labels.every(label => domainLabelPattern.test(label))
    || !/[a-z]/i.test(labels.at(-1) ?? '')) {
    return '请输入有效的 ASCII 邮箱地址'
  }
  return ''
}

export function passwordError(value: string, minimum: 1 | 15): string {
  if (!value) return '请输入密码'
  if (/[\uD800-\uDFFF]/u.test(value)) return '密码中包含无效字符'

  const length = Array.from(value.normalize('NFC')).length
  if (length < minimum || length > 128) return `密码须为 ${minimum}–128 个字符`
  return ''
}
