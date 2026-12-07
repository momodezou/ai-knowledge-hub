import { embeddingInputLimit } from '../infrastructure/embedding/provider.js';

const target = 800;
const overlap = 100;
export const maxDocumentChunks = 128;
export const maxDocumentEmbeddingCharacters = 100_000;
const maxHeadingCharacters = 500;

export class MarkdownChunkLimitError extends Error {}

interface MarkdownChunk {
  position: number;
  content: string;
  headingPath: readonly string[];
}

// Keep source line order and ignore apparent headings inside fenced code.
function* blocks(content: string) {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  let fence: string | undefined;
  let code: string[] = [];
  let indented: string[] = [];
  let indentedBlanks: string[] = [];
  for (const line of lines) {
    if (fence) {
      code.push(line);
      const close = /^ {0,3}(\x60+|~+)[ \t]*$/.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) {
        yield { content: code.join('\n') };
        fence = undefined;
        code = [];
      }
      continue;
    }

    const indentation = /^(?: {4}|\t)/.test(line);
    if (indented.length) {
      if (!line.trim()) {
        indentedBlanks.push(line);
        continue;
      }
      if (indentation) {
        for (const blank of indentedBlanks) indented.push(blank);
        indented.push(line);
        indentedBlanks = [];
        continue;
      }
      yield { content: indented.join('\n') };
      indented = [];
      indentedBlanks = [];
    }
    if (!paragraph.length && indentation && line.trim()) {
      indented = [line];
      continue;
    }

    const open = /^ {0,3}(\x60{3,}(?!\x60)[^\x60]*|~{3,}.*)$/.exec(line);
    const atx = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line);
    const setext = paragraph.length && !/^(?: {4}|\t)/.test(paragraph[0])
      ? /^ {0,3}(=+|-+)[ \t]*$/.exec(line) : null;
    if (setext) {
      yield { content: [...paragraph, line].join('\n'), level: setext[1][0] === '=' ? 1 : 2 };
      paragraph = [];
    } else if (open || atx || !line.trim()) {
      if (paragraph.length) yield { content: paragraph.join('\n') };
      paragraph = [];
      if (atx) yield { content: line, level: atx[1].length };
      if (open) {
        fence = /^(?:\x60+|~+)/.exec(open[1])![0];
        code = [line];
      }
    } else {
      paragraph.push(line);
    }
  }
  if (fence) yield { content: code.join('\n') };
  if (indented.length) yield { content: indented.join('\n') };
  if (paragraph.length) yield { content: paragraph.join('\n') };
}

export function chunkMarkdown(content: string): MarkdownChunk[] {
  if (!content.trim()) return [];

  const result: MarkdownChunk[] = [];
  const headings: { level: number; content: string }[] = [];
  let path: readonly string[] = [];
  let context = '';
  let contextLength = 0;
  let pendingHeading = false;
  let body = '';
  let bodyLength = 0;
  let total = 0;

  function emit(text: string) {
    const input = context && text ? [context, text].join('\n\n') : context || text;
    total += [...input].length;
    if (result.length >= maxDocumentChunks || total > maxDocumentEmbeddingCharacters) {
      throw new MarkdownChunkLimitError('Markdown exceeds the document embedding budget.');
    }
    result.push({ position: result.length, content: input, headingPath: path });
    pendingHeading = false;
  }

  function flush() {
    if (body || pendingHeading) emit(body);
    body = '';
    bodyLength = 0;
  }

  for (const block of blocks(content)) {
    if (block.level) {
      flush();
      while (headings.length && headings.at(-1)!.level >= block.level) headings.pop();
      headings.push({ level: block.level, content: block.content });
      path = headings.map(heading => heading.content);
      context = path.join('\n');
      const length = [...context].length;
      if (length > maxHeadingCharacters) throw new MarkdownChunkLimitError('Markdown heading path exceeds embedding limits.');
      contextLength = length + 2;
      pendingHeading = true;
      continue;
    }

    const characters = [...block.content];
    const maxBody = embeddingInputLimit - contextLength;
    const targetBody = target - contextLength;
    if (characters.length > maxBody) {
      // A heading already belongs to these fragments. Flush only any previous body.
      if (body) flush();
      let start = 0;
      while (start < characters.length) {
        let end = Math.min(start + targetBody, characters.length);
        if (end < characters.length) {
          const newline = characters.slice(end - overlap, end).lastIndexOf('\n');
          if (newline >= 0) end = end - overlap + newline + 1;
        }
        const fragment = characters.slice(start, end).join('');
        if (fragment.trim()) emit(fragment);
        if (end === characters.length) break;
        start = end - overlap;
      }
      continue;
    }
    if (body && bodyLength + 2 + characters.length > targetBody) flush();
    if (body) {
      body += '\n\n';
      bodyLength += 2;
    }
    body += block.content;
    bodyLength += characters.length;
  }
  flush();
  return result;
}
