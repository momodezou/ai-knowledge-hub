<script setup lang="ts">
import { RouterLink } from 'vue-router'
</script>

<template>
  <el-container class="shell" direction="vertical">
    <el-header class="site-header">
      <div class="frame">
        <RouterLink class="brand" :to="{ name: 'home' }">AI Knowledge Hub</RouterLink>
      </div>
    </el-header>
    <el-main class="content frame">
      <slot />
    </el-main>
  </el-container>
</template>

<style scoped lang="scss">
.shell {
  min-height: 100vh;
}

.frame {
  width: min(100%, var(--content-width));
  margin-inline: auto;
  padding-inline: clamp(1.25rem, 5vw, 3rem);
}

.site-header {
  display: flex;
  align-items: center;
  padding: 0;
  border-block-end: 1px solid var(--color-border);
  background: var(--color-surface);
}

.brand {
  color: var(--color-text);
  font-weight: 700;
  text-decoration: none;
}

.brand:hover {
  color: var(--color-accent);
}

.content {
  padding-block: clamp(4rem, 11vw, 9rem);
}
</style>
