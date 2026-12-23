<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { USE_MOCK } from './api/config'
import { loadAccount, submitAuth, type Account } from './api/session'
import { restoreAccountContext } from './stores/session'

const modeLabel = computed(() => (USE_MOCK ? 'mock 模式' : 'real 模式'))
const account = ref<Account | null>(null)
const ready = ref(USE_MOCK)
const busy = ref(false)
const registering = ref(false)
const username = ref('')
const password = ref('')
const invitation = ref('')
const error = ref('')
const notice = ref('')
import { Boxes, ArrowRight, Eye, EyeOff, UserRound, LockKeyhole, Ticket } from 'lucide-vue-next'
import Workspace from './components/Workspace.vue'
import DocumentArt from './components/DocumentArt.vue'
import './styles/workspace.css'
const reveal = ref(false)
const router = useRouter()
const rolePath = computed(() => account.value?.role === 'auditor' ? '/audit' : `/${account.value?.role}`)

onMounted(async () => {
  if (USE_MOCK) return
  document.title = '登录 · 链证'
  try {
    account.value = await loadAccount()
    if (account.value) {
      restoreAccountContext()
      await router.isReady()
      // 未登录直达任意业务页（含他人的旧地址）时，先回到登录页，登录后再进入本角色工作台。
      if (router.currentRoute.value.path !== rolePath.value) await router.replace({ path: '/', query: router.currentRoute.value.fullPath === '/' ? {} : { from: router.currentRoute.value.fullPath } })
    }
    ready.value = true
  } catch {
    error.value = '暂时无法加载会话，请刷新页面重试'
  }
})

async function act(action: 'login' | 'register' | 'logout') {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const input: Record<string, string> = action === 'logout' ? {} : { username: username.value, password: password.value }
    await submitAuth(action, action === 'register' ? { ...input, invitation: invitation.value } : input)
    if (action === 'register') {
      registering.value = false
      invitation.value = ''
      notice.value = '注册成功，请登录'
    }
  } catch (err) {
    error.value = err instanceof TypeError ? '暂时无法连接登录服务' : (err as Error).message
  } finally {
    password.value = ''
    busy.value = false
  }
}
</script>

<template>
  <template v-if="USE_MOCK">
    <header class="topbar"><nav class="topnav">
      <RouterLink to="/supervisor">采购主管</RouterLink>
      <RouterLink to="/supplier">供应商</RouterLink>
      <RouterLink to="/audit">审计</RouterLink>
    </nav><span class="mode-badge mock">{{ modeLabel }}</span></header>
    <main class="page"><RouterView /></main>
  </template>
  <Workspace v-else-if="ready && account" :account="account" :busy="busy" :error="error" @logout="act('logout')" />
  <main v-else class="login-page">
    <div class="login-card">
      <div class="login-cover">
        <div class="wordmark"><Boxes />链证 <small>ChainPermit</small></div>
        <DocumentArt />
        <div><h2>采购协作平台</h2><p>采购审批 · 供应商接单 · 订单追溯</p></div>
      </div>
      <form class="account-form" @submit.prevent="act(registering ? 'register' : 'login')">
        <h1>{{ registering ? '邀请注册' : '登录工作台' }}</h1>
        <p v-if="error" class="banner banner-error" role="alert">{{ error }}</p>
        <p v-if="notice" class="banner" role="status">{{ notice }}</p>
        <p v-if="!ready && !error" role="status">正在检查登录状态</p>
        <template v-if="ready">
          <label v-if="registering">邀请码<span><Ticket /><input v-model.trim="invitation" placeholder="请输入机构邀请码" required autocomplete="off" /></span></label>
          <label>用户名<span><UserRound /><input v-model.trim="username" required autocomplete="username" placeholder="请输入用户名" /></span></label>
          <small v-if="registering">3–48 位英文字母、数字、下划线或连字符</small>
          <label>密码<span><LockKeyhole /><input v-model="password" required :type="reveal ? 'text' : 'password'" :autocomplete="registering ? 'new-password' : 'current-password'" :placeholder="registering ? '请输入 12–128 位密码' : '请输入密码'" />
            <button type="button" :aria-label="reveal ? '隐藏密码' : '显示密码'" @click="reveal = !reveal"><component :is="reveal ? EyeOff : Eye" /></button></span>
          </label>
          <button class="primary" :disabled="busy" type="submit">{{ busy ? '请稍候…' : registering ? '注册' : '登录' }}<ArrowRight /></button>
          <button class="switch" :disabled="busy" type="button" @click="registering = !registering; error = ''; notice = ''; reveal = false; password = ''">
            {{ registering ? '返回登录' : '使用邀请码注册' }}
          </button>
        </template>
      </form>
    </div>
  </main>
</template>
