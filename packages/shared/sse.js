// @ts-check

const maxEventLength = 64 * 1024;

/**
 * @param {ReadableStream<Uint8Array>} body
 * @param {AbortSignal} signal
 * @returns {AsyncGenerator<import('./sse.d.ts').ServerSentEvent>}
 */
export async function* readEventStream(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  const lineEnd = /[\r\n]/g;
  /** @type {string[]} */
  let data = [];
  let event = '';
  let line = '';
  let eventLength = 0;
  let skipLF = false;
  let ended = false;

  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      ended = done === true;
      const text = decoder.decode(value, { stream: !done });
      let offset = 0;
      while (offset < text.length) {
        if (skipLF && text[offset] === '\n') offset += 1;
        skipLF = false;
        lineEnd.lastIndex = offset;
        const end = lineEnd.exec(text);
        line += text.slice(offset, end?.index ?? text.length);
        if (eventLength + line.length > maxEventLength) throw new Error('SSE event is too large');
        if (!end) break;
        offset = end.index + 1;
        skipLF = end[0] === '\r';

        if (!line) {
          const frame = data.length ? { event: event || 'message', data: data.join('\n') } : undefined;
          event = '';
          data = [];
          eventLength = 0;
          if (frame) {
            signal.throwIfAborted();
            yield frame;
          }
          continue;
        }

        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let fieldValue = colon < 0 ? '' : line.slice(colon + 1);
        if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
        if (field === 'event') event = fieldValue;
        if (field === 'data') data.push(fieldValue);
        if (field === 'event' || field === 'data') eventLength += line.length + 1;
        line = '';
      }
      // SSE dispatches only events terminated by an empty line.
      if (done) return;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!ended) cancel();
    reader.releaseLock();
  }
}
