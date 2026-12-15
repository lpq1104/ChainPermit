import { createRouter, createWebHistory } from 'vue-router'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: '/supervisor' },
    {
      path: '/supervisor',
      name: 'supervisor',
      component: () => import('./views/SupervisorView.vue'),
      meta: { title: '采购主管' },
    },
    {
      path: '/supplier',
      name: 'supplier',
      component: () => import('./views/SupplierView.vue'),
      meta: { title: '供应商' },
    },
    {
      path: '/audit',
      name: 'audit',
      component: () => import('./views/AuditView.vue'),
      meta: { title: '审计' },
    },
    { path: '/:pathMatch(.*)*', redirect: '/supervisor' },
  ],
})

router.afterEach((to) => {
  const role = to.meta.title as string | undefined
  document.title = role ? `${role} · 链证操作台` : '链证操作台'
})

export default router
