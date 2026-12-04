<template>
  <div class="workspace">
    <section class="intro" aria-labelledby="home-title">
      <h1 id="home-title">欢迎使用 AI Knowledge Hub</h1>
      <p>在这里整理学习资料，建立自己的知识库。</p>
    </section>
    <section class="library" aria-labelledby="library-title">
      <span class="library-icon" aria-hidden="true"><i></i><i></i><i></i></span>
      <div>
        <h2 id="library-title">知识库</h2>
        <p>知识库功能即将开放。</p>
      </div>
    </section>
  </div>
</template>

<style scoped lang="scss">
.intro {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  padding: clamp(2rem, 6vw, 4.8rem);
  border-radius: 18px;
  background: #193d2e;
  color: #f6f6e6;

  &::after {
    position: absolute;
    z-index: -1;
    bottom: -13rem;
    right: -5rem;
    width: 30rem;
    height: 30rem;
    border: 1px solid rgb(235 239 213 / 18%);
    border-radius: 50%;
    box-shadow: 0 0 0 2.25rem rgb(235 239 213 / 5%), 0 0 0 4.5rem rgb(235 239 213 / 5%);
    content: '';
  }

  h1 {
    max-width: 42rem;
    font-size: clamp(1.9rem, 4vw, 3.15rem);
    line-height: 1.18;
    letter-spacing: -0.045em;
  }

  p {
    margin-block-start: 1rem;
    color: #d4dfca;
  }
}

.library {
  display: flex;
  align-items: center;
  gap: 1.15rem;
  margin-block-start: 1.45rem;
  padding: clamp(1.25rem, 3vw, 2rem);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  background: #fffef9;

  h2 { margin: 0 0 0.2rem; font-size: 1.12rem; }
  p { color: var(--color-muted); font-size: 0.9rem; }
}

.library-icon {
  display: grid;
  grid-auto-flow: column;
  place-content: center;
  gap: 3px;
  width: 46px;
  height: 46px;
  flex: none;
  border-radius: 10px;
  background: #e8eddd;

  i { width: 4px; height: 16px; border-radius: 1px; background: #3c6247; }
  i:last-child { transform: rotate(-13deg); }
}
</style>
