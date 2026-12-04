<template>
  <RouterLink class="brand-link" :to="{ name: 'home' }">
    <span class="brand-icon" aria-hidden="true"><span></span><span></span></span>
    <span>AI Knowledge Hub</span>
  </RouterLink>
</template>

<style scoped>
.brand-link {
  display: inline-flex;
  align-items: center;
  gap: 0.68rem;
  color: var(--color-text);
  font-size: 1.03rem;
  font-weight: 750;
  letter-spacing: -0.035em;
  text-decoration: none;
}

.brand-icon {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  place-content: center;
  gap: 2px;
  width: 34px;
  height: 34px;
  padding: 8px;
  border-radius: 9px;
  background: var(--color-accent);
}

.brand-icon span {
  height: 13px;
  border: 1px solid #f7f6e9;
  border-radius: 2px 4px 2px 2px;
  transform: skewY(12deg);
}

.brand-icon span + span {
  border-radius: 4px 2px 2px;
  transform: skewY(-12deg);
}
</style>
