<template>
  <section class="intro" aria-labelledby="home-title">
    <h1 id="home-title">AI 智能知识库与学习助手</h1>
    <p>整理学习资料，向自己的知识库提问，并回顾回答引用的原文。</p>
  </section>
</template>

<style scoped lang="scss">
.intro {
  max-width: 45rem;
  padding-block-start: 1.5rem;
  border-block-start: 2px solid var(--color-accent);

  h1 {
    font-size: clamp(2rem, 5vw, 3.5rem);
    line-height: 1.25;
  }

  p {
    margin-block-start: 1.25rem;
    color: var(--color-muted);
    font-size: clamp(1rem, 2vw, 1.1875rem);
  }
}
</style>
