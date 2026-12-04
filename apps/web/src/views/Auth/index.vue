<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { HttpError } from '@/api/http'
import AuthFrame from '@/layouts/AuthFrame.vue'
import { returnToApp } from '@/router/return-to-app'
import { useAuthStore } from '@/stores/auth'
import { emailError, passwordError } from '@/utils/auth-validation'

const props = defineProps<{ mode: 'login' | 'register' }>()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const isRegistration = computed(() => props.mode === 'register')
const registeredEmail = props.mode === 'login' ? auth.takeRegisteredEmail() : undefined
const email = ref(registeredEmail ?? '')
const password = ref('')
const confirmation = ref('')
const showPassword = ref(false)
const showConfirmation = ref(false)
const submitting = ref(false)
const notice = ref('')
const retrySeconds = ref(0)
const errors = reactive({ email: '', password: '', confirmation: '' })
const destination = computed(() => returnToApp(router, route.query.redirect))
const nextQuery = computed(() => destination.value === '/app' ? {} : { redirect: destination.value })
let timer: number | undefined

function stopCountdown() {
  window.clearInterval(timer)
  timer = undefined
}

onBeforeUnmount(stopCountdown)

function startCountdown(seconds: number) {
  stopCountdown()
  const deadline = Date.now() + seconds * 1000
  retrySeconds.value = seconds
  timer = window.setInterval(() => {
    retrySeconds.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    if (!retrySeconds.value) stopCountdown()
  }, 250)
}

function showValidation(details: unknown) {
  if (!Array.isArray(details)) return false
  for (const item of details as unknown[]) {
    if (!item || typeof item !== 'object' || !('field' in item) || !('reason' in item)) continue
    if (item.field === 'email') {
      errors.email = item.reason === 'required' ? '请输入邮箱' : emailError(email.value) || '请检查邮箱格式'
    } else if (item.field === 'password') {
      errors.password = item.reason === 'weak_password'
        ? '此密码较容易被猜到，请换一个'
        : passwordError(password.value, isRegistration.value ? 15 : 1) || '请检查密码格式'
    }
  }
  return Boolean(errors.email || errors.password)
}

function showError(error: unknown) {
  if (error instanceof HttpError) {
    if (error.code === 'VALIDATION_ERROR' && showValidation(error.details)) return
    if (error.status === 401 && error.code === 'INVALID_CREDENTIALS') {
      notice.value = '邮箱或密码不正确。'
      return
    }
    if (error.status === 409 && error.code === 'EMAIL_ALREADY_REGISTERED') {
      errors.email = '此邮箱已注册，可以直接登录'
      return
    }
    if (error.status === 429 && error.code === 'RATE_LIMITED') {
      if (error.retryAfterSeconds) startCountdown(error.retryAfterSeconds)
      notice.value = '尝试次数过多，请稍后重试。'
      return
    }
    if (error.status === 503 && error.code === 'RATE_LIMITER_UNAVAILABLE') {
      notice.value = '登录服务暂不可用，请稍后重试。'
      return
    }
  }
  notice.value = isRegistration.value ? '暂时无法注册，请稍后重试。' : '暂时无法登录，请稍后重试。'
}

async function submit() {
  if (submitting.value || retrySeconds.value) return
  notice.value = ''
  errors.email = emailError(email.value)
  errors.password = passwordError(password.value, isRegistration.value ? 15 : 1)
  const normalized = password.value.normalize('NFC')
  errors.confirmation = isRegistration.value && confirmation.value.normalize('NFC') !== normalized
    ? '两次输入的密码不一致'
    : ''
  if (errors.email || errors.password || errors.confirmation) return

  submitting.value = true
  const returnPath = destination.value
  const returnQuery = nextQuery.value
  try {
    if (isRegistration.value) {
      await auth.register(email.value.trim(), normalized)
      await router.replace({ name: 'login', query: returnQuery })
    } else {
      await auth.login(email.value.trim(), normalized)
      await router.replace(returnPath)
    }
  } catch (error) {
    showError(error)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <AuthFrame>
    <section class="auth-content" aria-labelledby="auth-title">
      <h1 id="auth-title">{{ isRegistration ? '创建账号' : '登录知识库' }}</h1>
      <p v-if="registeredEmail" class="success" role="status">
        注册成功，可以使用刚创建的账号登录。
      </p>

      <el-form
        class="auth-form"
        label-position="top"
        novalidate
        :aria-busy="submitting"
        @submit.prevent="submit"
      >
        <el-form-item label="邮箱" for="auth-email" :error="errors.email">
          <el-input
            id="auth-email"
            v-model="email"
            type="email"
            autocomplete="username"
            placeholder="name@example.com"
            :disabled="submitting"
            :aria-invalid="Boolean(errors.email)"
            :aria-describedby="errors.email ? 'email-error' : undefined"
            @input="errors.email = ''"
          />
          <template #error="{ error }"><span id="email-error" class="field-error">{{ error }}</span></template>
        </el-form-item>
        <el-form-item label="密码" for="auth-password" :error="errors.password">
          <el-input
            id="auth-password"
            v-model="password"
            :type="showPassword ? 'text' : 'password'"
            :autocomplete="isRegistration ? 'new-password' : 'current-password'"
            :aria-describedby="[isRegistration ? 'password-guide' : '', errors.password ? 'password-error' : ''].filter(Boolean).join(' ') || undefined"
            :aria-invalid="Boolean(errors.password)"
            placeholder="请输入密码"
            :disabled="submitting"
            @input="errors.password = ''; errors.confirmation = ''"
          >
            <template #suffix>
              <button class="visibility" type="button" :aria-pressed="showPassword"
                aria-label="显示或隐藏密码" @click="showPassword = !showPassword">
                {{ showPassword ? '隐藏' : '显示' }}
              </button>
            </template>
          </el-input>
          <p v-if="isRegistration" id="password-guide" class="guide">15–128 个字符，可以包含空格。</p>
          <template #error="{ error }"><span id="password-error" class="field-error">{{ error }}</span></template>
        </el-form-item>
        <el-form-item v-if="isRegistration" label="确认密码" for="auth-confirmation" :error="errors.confirmation">
          <el-input
            id="auth-confirmation"
            v-model="confirmation"
            :type="showConfirmation ? 'text' : 'password'"
            autocomplete="new-password"
            placeholder="请再次输入密码"
            :aria-invalid="Boolean(errors.confirmation)"
            :aria-describedby="errors.confirmation ? 'confirmation-error' : undefined"
            :disabled="submitting"
            @input="errors.confirmation = ''"
          >
            <template #suffix>
              <button class="visibility" type="button" :aria-pressed="showConfirmation"
                aria-label="显示或隐藏确认密码" @click="showConfirmation = !showConfirmation">
                {{ showConfirmation ? '隐藏' : '显示' }}
              </button>
            </template>
          </el-input>
          <template #error="{ error }"><span id="confirmation-error" class="field-error">{{ error }}</span></template>
        </el-form-item>

        <p v-if="notice" class="form-notice" role="alert">{{ notice }}</p>
        <el-button
          class="submit"
          type="primary"
          native-type="submit"
          :loading="submitting"
          :disabled="retrySeconds > 0"
        >
          {{ retrySeconds ? `${retrySeconds} 秒后可重试` : isRegistration ? '注册' : '登录' }}
        </el-button>
      </el-form>

      <p class="route-switch">
        {{ isRegistration ? '已有账号？' : '还没有账号？' }}
        <RouterLink :to="{ name: isRegistration ? 'login' : 'register', query: nextQuery }">
          {{ isRegistration ? '返回登录' : '注册账号' }}
        </RouterLink>
      </p>
    </section>
  </AuthFrame>
</template>

<style scoped>
.auth-content h1 {
  color: var(--color-text);
  margin-block-end: 2rem;
  font-size: clamp(2.18rem, 3.6vw, 3.125rem);
  line-height: 1.2;
  font-weight: 720;
  letter-spacing: -0.055em;
}

.auth-form :deep(.el-form-item) { margin-bottom: 1.6rem; }
.auth-form :deep(.el-form-item__label) { color: var(--color-text); font-weight: 650; }
.auth-form :deep(.el-input__wrapper) {
  min-height: 48px;
  padding-inline: 0.9rem;
  border-radius: 8px;
  background: #fffef8;
}

.auth-form :deep(.el-input) {
  --el-input-border-color: #ccd4c8;
  --el-input-text-color: var(--color-text);
  --el-input-placeholder-color: #6c796e;
}

.field-error {
  width: 100%;
  margin-block-start: 0.2rem;
  color: #962f26;
  font-size: 0.8rem;
  line-height: 1.4;
}

.visibility {
  padding: 0.18rem 0.1rem;
  border: 0;
  background: transparent;
  color: #415b46;
  font: inherit;
  font-size: 0.82rem;
  cursor: pointer;
}

.guide {
  width: 100%;
  margin-top: 0.35rem;
  color: var(--color-muted);
  font-size: 0.8rem;
  line-height: 1.45;
}

.submit {
  width: 100%;
  height: 50px;
  border-radius: 8px;
  font-size: 1rem;
  font-weight: 650;
}

.form-notice, .success {
  padding: 0.7rem 0.85rem;
  margin-block-end: 1rem;
  border-radius: 8px;
  font-size: 0.875rem;
  line-height: 1.55;
}

.form-notice { background: #f7ece7; color: #8c332a; }
.success { background: #e7efe1; color: #234b35; }

.route-switch {
  margin-block-start: 1.65rem;
  color: var(--color-muted);
  font-size: 0.9rem;
}

.route-switch a {
  margin-inline-start: 0.15rem;
  color: var(--color-accent);
  font-weight: 650;
  text-underline-offset: 0.2em;
}
</style>
