<script setup lang="ts">
import picture from '@/assets/images/auth-reading-desk.jpg'
import BrandLink from '@/components/BrandLink.vue'
</script>

<template>
  <div class="auth-frame">
    <div class="auth-pane">
      <header class="auth-header"><BrandLink /></header>
      <main class="auth-main">
        <div class="auth-body"><slot /></div>
      </main>
    </div>
    <div class="auth-visual" aria-hidden="true">
      <img :src="picture" alt="" width="1024" height="1536" fetchpriority="high" />
    </div>
  </div>
</template>

<style scoped>
.auth-frame {
  min-height: 100vh;
  min-height: 100svh;
  display: grid;
  grid-template-columns: minmax(0, 1.02fr) minmax(0, 0.98fr);
  background: #f8f7f0;
  padding: 16px;
}

.auth-pane {
  min-width: 0;
  display: grid;
  grid-template-rows: auto 1fr;
  padding-inline: clamp(1.25rem, 4.1vw, 4.7rem);
}

.auth-header {
  display: flex;
  align-items: center;
  padding-top: clamp(1rem, 2.7vw, 2.15rem);
}

.auth-main {
  display: grid;
  align-items: center;
  justify-items: center;
  min-width: 0;
  padding-block: 2.6rem 4rem;
}

.auth-body {
  width: min(100%, 24.25rem);
}

.auth-visual {
  position: relative;
  overflow: hidden;
  min-height: 36rem;
  border-radius: 18px;
  background: #233429;
}

.auth-visual::after {
  position: absolute;
  inset: 12px;
  border: 1px solid rgb(253 248 229 / 24%);
  border-radius: 10px;
  pointer-events: none;
  content: '';
}

.auth-visual img {
  position: absolute;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 54%;
}

@media (max-width: 780px) {
  .auth-frame { grid-template-columns: minmax(0, 1fr); padding: 0; }
  .auth-pane { padding-inline: clamp(1.5rem, 6vw, 3rem); }
  .auth-header { padding-top: 1.35rem; }
  .auth-main { align-items: start; padding-block: clamp(3.5rem, 10vh, 6rem) 2rem; }
  .auth-visual { display: none; }
}
</style>
