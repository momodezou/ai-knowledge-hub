<script lang="ts">
import MarkdownIt from 'markdown-it'
import DOMPurify from 'dompurify'

const markdown = new MarkdownIt({ html: false })
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index]?.content ?? '')
</script>

<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ content: string }>()
const html = computed(() => DOMPurify.isSupported ? DOMPurify.sanitize(markdown.render(props.content), {
  ALLOWED_TAGS: [
    'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'li', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
  ],
  ALLOWED_ATTR: ['href', 'title', 'start'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
}) : '')
</script>

<template>
  <div class="markdown-body" v-html="html"></div>
</template>

<style scoped>
.markdown-body { overflow-wrap: anywhere; line-height: 1.65; }
.markdown-body :deep(p), .markdown-body :deep(pre), .markdown-body :deep(blockquote) { margin-block: 0.75rem; }
.markdown-body :deep(pre) { overflow: auto; padding: 0.75rem; border-radius: 6px; background: #edf0e9; }
.markdown-body :deep(blockquote) { padding-inline-start: 0.75rem; border-inline-start: 3px solid var(--color-border); }
.markdown-body :deep(table) { border-collapse: collapse; }
.markdown-body :deep(td), .markdown-body :deep(th) { border: 1px solid var(--color-border); padding: 0.35rem; }
</style>
