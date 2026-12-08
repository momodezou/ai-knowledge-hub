import { randomUUID } from 'node:crypto';
import type { AskConversationResponse, ConversationStreamEvents } from '@ai-knowledge-hub/shared';
import type { Context } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import type { RagProgress } from '../service/rag.service.js';

export async function streamConversation(ctx: Context,
  ask: (signal: AbortSignal, progress: RagProgress) => Promise<AskConversationResponse>): Promise<void> {
  const { res } = ctx;
  const control = new AbortController();
  const requestId = randomUUID();
  let assistantMessageId: string | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;

  function disconnect() {
    clearTimeout(heartbeat);
    if (!res.writableFinished) control.abort();
  }

  function write(frame: string) {
    if (control.signal.aborted || res.destroyed || res.writableEnded) return;
    res.write(frame);
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => write(': heartbeat\n\n'), 15_000);
  }

  function send<Event extends keyof ConversationStreamEvents>(event: Event, data: ConversationStreamEvents[Event]) {
    write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  res.once('close', disconnect);
  res.once('error', disconnect);
  if (res.destroyed) disconnect();
  try {
    const answer = await ask(control.signal, {
      start(turn) {
        if (control.signal.aborted) return;
        assistantMessageId = turn.assistantMessage.id;
        ctx.status = 200;
        ctx.set('Content-Type', 'text/event-stream; charset=utf-8');
        ctx.set('Cache-Control', 'no-store, no-transform');
        ctx.set('X-Accel-Buffering', 'no');
        ctx.respond = false;
        send('message.start', { ...turn, requestId });
      },
      delta(delta) {
        if (assistantMessageId) send('message.delta', { assistantMessageId, delta });
      },
    });
    if (assistantMessageId) send('message.done', { ...answer, requestId });
  } catch (cause) {
    if (!assistantMessageId) throw cause;
    const error = cause instanceof ApiError ? cause : new ApiError('INTERNAL_SERVER_ERROR');
    if (error.status >= 500) ctx.logger.error('RAG stream failed %j', { requestId, code: error.code });
    send('message.error', { requestId, assistantMessageId, code: error.code, message: error.publicMessage });
  } finally {
    clearTimeout(heartbeat);
    if (assistantMessageId && !res.destroyed && !res.writableEnded) res.end();
    res.off('close', disconnect);
    res.off('error', disconnect);
  }
}
