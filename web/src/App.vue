<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { USE_MOCK } from './api/config'
import { loadAccount, submitAuth, type Account } from './api/session'
import { restoreAccountContext } from './stores/session'

const modeLabel = computed(() => (USE_MOCK ? 'mock 模式' : 'real 模式'))
const roleLabels = { supervisor: '采购主管', supplier: '供应商', auditor: '审计员' }
const account = ref<Account | null>(null)
const ready = ref(USE_MOCK)
const busy = ref(false)
const registering = ref(false)
const username = ref('')
const password = ref('')
const invitation = ref('')
const error = ref('')
const notice = ref('')
const route = useRoute()
const router = useRouter()
const rolePath = computed(() => account.value?.role === 'auditor' ? '/audit' : `/${account.value?.role}`)

onMounted(async () => {
  if (USE_MOCK) return
  try {
    account.value = await loadAccount()
    if (account.value) {
      restoreAccountContext()
      await router.replace(rolePath.value)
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
  <header class="topbar">
    <div class="brand">
      <span class="brand-dot" aria-hidden="true"></span>
      链证 ChainPermit 操作台
    </div>
    <nav v-if="USE_MOCK" class="topnav" aria-label="角色导航">
      <RouterLink to="/supervisor">采购主管</RouterLink>
      <RouterLink to="/supplier">供应商</RouterLink>
      <RouterLink to="/audit">审计</RouterLink>
    </nav>
    <span v-if="USE_MOCK" class="mode-badge mock" role="status">{{ modeLabel }}</span>
    <template v-if="ready && account">
      <nav class="topnav" aria-label="角色导航">
        <RouterLink :to="rolePath">{{ roleLabels[account.role] }}</RouterLink>
      </nav>
      <span>{{ account.username }}</span>
      <button type="button" :disabled="busy" @click="act('logout')">退出</button>
    </template>
  </header>

  <main class="page">
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!ready && !error" role="status">正在检查登录状态</p>
    <form v-else-if="ready && !USE_MOCK && !account" class="account-form" @submit.prevent="act(registering ? 'register' : 'login')">
      <h1>{{ registering ? '使用邀请码注册' : '登录' }}</h1>
      <p v-if="notice" role="status">{{ notice }}</p>
      <label v-if="registering">邀请码 <input v-model.trim="invitation" required autocomplete="off" /></label>
      <label>用户名 <input v-model.trim="username" required autocomplete="username" /></label>
      <label>密码 <input v-model="password" required type="password" :autocomplete="registering ? 'new-password' : 'current-password'" /></label>
      <button :disabled="busy" type="submit">{{ registering ? '注册' : '登录' }}</button>
      <button :disabled="busy" type="button" @click="registering = !registering; error = ''; notice = ''">
        {{ registering ? '返回登录' : '使用邀请码注册' }}
      </button>
    </form>
    <RouterView v-else-if="ready && (USE_MOCK || (account && route.path === rolePath))" />
    <p v-else-if="ready && account"><RouterLink :to="rolePath">返回我的工作台</RouterLink></p>
  </main>

  <footer class="page-footer">
    ChainPermit 课程项目 · 前端操作台 · 接口契约 docs/api-contract.md
  </footer>
</template>

<style scoped>
.account-form {
  max-width: 28rem;
  margin: 2rem auto;
  display: grid;
  gap: 1rem;
}
.account-form label {
  display: grid;
  gap: 0.375rem;
}
</style>
