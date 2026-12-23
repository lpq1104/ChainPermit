<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Boxes, LayoutDashboard, ClipboardList, ClipboardCheck, PackageCheck, PackageOpen, ScanSearch, FileCheck2, LogOut, Menu, X, ChevronRight, Building2 } from 'lucide-vue-next'
import type { Account } from '../api/session'
import Dashboard from './Dashboard.vue'
import OrderInbox from './OrderInbox.vue'
import InquiryInbox from './InquiryInbox.vue'
import SupplierCatalog from './SupplierCatalog.vue'

const props = defineProps<{ account: Account; busy: boolean; error: string }>()
defineEmits<{ logout: [] }>()
const route = useRoute()
const router = useRouter()
const open = ref(false)
const menus = {
  supervisor: [
    { id: 'home', label: '工作台', icon: LayoutDashboard },
    { id: 'requests', label: '采购申请', icon: ClipboardList },
    { id: 'review', label: '待我审批', icon: ClipboardCheck },
    { id: 'orders', label: '订单跟踪', icon: PackageOpen },
  ],
  supplier: [
    { id: 'catalog', label: '商品报价', icon: ClipboardList },
    { id: 'inquiries', label: '询价大厅', icon: ClipboardCheck },
    { id: 'pending', label: '待确认订单', icon: PackageOpen },
    { id: 'confirmed', label: '已确认订单', icon: PackageCheck },
  ],
  auditor: [
    { id: 'history', label: '订单追溯', icon: ScanSearch },
    { id: 'materials', label: '材料核验', icon: FileCheck2 },
  ],
}
const role = props.account.role
const identity = { supervisor: ['采购机构','采购主管'], supplier: ['供应机构','供应商'], auditor: ['审计机构','审计员'] }[role]
const path = role === 'auditor' ? '/audit' : '/' + role
const menu = menus[role]
const current = computed(() => menu.find(item => item.id === route.query.view) ?? menu[0])
const detail = computed(() => route.query.detail === '1')
watch(() => route.fullPath, () => {
  if (route.path !== path) void router.replace(path)
  open.value = false
  window.scrollTo(0, 0)
  document.title = current.value.label + ' · 链证'
}, { immediate: true })
</script>

<template>
  <div class="workspace">
    <button v-if="open" class="shade" aria-label="关闭菜单" @click="open = false"></button>
    <aside :class="{ expanded: open }" @keydown.esc="open = false">
      <RouterLink :to="path" class="wordmark"><Boxes />链证 <small>ChainPermit</small></RouterLink>
      <button class="mobile-toggle close-nav" aria-label="关闭菜单" @click="open = false"><X /></button>
      <nav aria-label="业务菜单">
        <RouterLink v-for="item in menu" :key="item.id" :to="{ path, query: { view: item.id } }"
          :class="{ selected: current.id === item.id }" @click="open = false">
          <component :is="item.icon" />{{ item.label }}
        </RouterLink>
      </nav>
      <div class="org"><Building2 />{{ identity[0] }}</div>
    </aside>
    <div class="desk">
      <header class="account-bar">
        <button class="mobile-toggle" aria-label="展开菜单" :aria-expanded="open" @click="open = true"><Menu /></button>
        <span class="crumb">{{ identity[0] }} <ChevronRight /> {{ current.label }}</span>
        <span class="avatar">{{ account.username[0].toUpperCase() }}</span>
        <div class="profile"><strong>{{ account.username }}</strong><small>{{ identity[1] }}</small></div>
        <button class="logout" :disabled="busy" @click="$emit('logout')"><LogOut />退出</button>
      </header>
      <main class="content">
        <p v-if="error" class="banner banner-error" role="alert">{{ error }}</p>
        <template v-if="detail && route.path === path">
          <RouterLink class="back-link" :to="{ path, query: { view: current.id } }">← 返回{{ current.label }}</RouterLink>
          <RouterView :key="String(route.query.order || route.query.copy || '')" />
        </template>
        <SupplierCatalog v-else-if="route.path === path && role==='supplier' && current.id==='catalog'" />
        <InquiryInbox v-else-if="route.path === path && role==='supplier' && current.id==='inquiries'" />
        <OrderInbox v-else-if="route.path === path && role !== 'supervisor'" :supplier="role==='supplier'" :view="current.id" :title="current.label" />
        <Dashboard v-else-if="route.path === path" :role="role" :view="current.id" :title="current.label" />
      </main>
    </div>
  </div>
</template>
