<template>
  <section class="management-page" aria-labelledby="admin-title">
    <h1 id="admin-title">管理员后台</h1>
    <nav class="management-links" aria-label="管理后台">
      <RouterLink :to="{ name: 'admin' }">系统摘要</RouterLink>
      <RouterLink :to="{ name: 'admin-users' }">用户管理</RouterLink>
      <RouterLink :to="{ name: 'admin-tasks' }">失败任务</RouterLink>
      <RouterLink :to="{ name: 'admin-audit-logs' }">审计日志</RouterLink>
    </nav>
    <RouterView />
  </section>
</template>

<style src="../management.css"></style>
