import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { ElButton, ElContainer, ElForm, ElFormItem, ElHeader, ElInput, ElMain } from 'element-plus'
import 'element-plus/es/components/button/style/css'
import 'element-plus/es/components/container/style/css'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/form/style/css'
import 'element-plus/es/components/form-item/style/css'
import 'element-plus/es/components/header/style/css'
import 'element-plus/es/components/input/style/css'
import 'element-plus/es/components/main/style/css'

import App from './App.vue'
import { connectHttpAuth } from './api/http'
import { createAppRouter } from './router'
import { useAuthStore } from './stores/auth'
import './assets/styles/index.scss'

const app = createApp(App)
const pinia = createPinia()
const auth = useAuthStore(pinia)
connectHttpAuth({ snapshot: auth.snapshot, expire: auth.expire })

app.use(pinia)
app.use(createAppRouter(pinia))
for (const component of [ElButton, ElContainer, ElForm, ElFormItem, ElHeader, ElInput, ElMain]) {
  app.use(component)
}
app.mount('#app')
