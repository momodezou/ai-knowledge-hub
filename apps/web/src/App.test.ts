import ElementPlus from 'element-plus'
import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'

import App from './App.vue'
import router from './router'

it('renders the home route inside the application shell', async () => {
  await router.replace('/')
  const wrapper = mount(App, { global: { plugins: [createPinia(), router, ElementPlus] } })

  try {
    expect(wrapper.get('header a').attributes('href')).toBe('/')
    expect(wrapper.get('main h1').text()).toBe('AI 智能知识库与学习助手')
  } finally {
    wrapper.unmount()
  }
})
