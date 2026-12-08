import type { AiOperation, Prisma } from '../generated/prisma/client.js';
import type { DatabaseClient } from './database/prisma.types.js';

export const aiLogCapacity = 128;
export const aiLogConcurrency = 2;
export const aiLogDrainMs = 2_500;

export interface AiCallContext {
  userId: string;
  taskId?: string;
  messageId?: string;
  deadline?: AbortSignal;
}

export interface AiCallMetrics {
  provider: string;
  model: string;
  requestId: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  error: string | null;
}

type LogRow = Prisma.AiLogUncheckedCreateInput;
type DropReason = 'capacity' | 'shutdown' | 'write_failed';

export function writeAiLog(db: DatabaseClient, data: LogRow) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '1500ms'`;
    await tx.aiLog.create({ data });
  }, { maxWait: 500, timeout: 2_000 });
}

export class AiLogQueue {
  private readonly pending: LogRow[] = [];
  private running = 0;
  private accepting = true;
  private readonly dropped = { capacity: 0, shutdown: 0, write_failed: 0 };
  private closing?: Promise<void>;
  private onIdle?: () => void;

  constructor(private readonly write: (row: LogRow) => Promise<unknown>,
    private readonly warn: (reason: DropReason, total: number) => void) {}

  observe(operation: AiOperation, metrics: AiCallMetrics, context?: AiCallContext): void {
    if (!context) return;
    if (!this.accepting) { this.drop('shutdown'); return; }
    if (this.pending.length + this.running >= aiLogCapacity) { this.drop('capacity'); return; }
    const errorCode = metrics.error === 'aborted' && context.deadline?.aborted ? 'timeout' : metrics.error;
    this.pending.push({
      userId: context.userId, taskId: context.taskId, messageId: context.messageId, requestId: metrics.requestId,
      model: metrics.provider + ':' + metrics.model, operation, durationMs: metrics.durationMs,
      inputTokens: metrics.inputTokens, outputTokens: metrics.outputTokens, totalTokens: metrics.totalTokens,
      status: errorCode === null ? 'success' : errorCode === 'aborted' ? 'cancelled' : 'failed', errorCode,
    });
    this.pump();
  }

  private drop(reason: DropReason, count = 1) {
    const total = this.dropped[reason] += count;
    if (total === count || total % 64 === 0 || count > 1) {
      try { this.warn(reason, total); } catch { /* Usage diagnostics are best effort. */ }
    }
  }

  private pump() {
    while (this.running < aiLogConcurrency && this.pending.length) {
      const row = this.pending.shift()!;
      this.running += 1;
      void Promise.resolve().then(() => this.write(row)).catch(() => this.drop('write_failed')).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
    if (!this.running && !this.pending.length) this.onIdle?.();
  }

  close(): Promise<void> {
    this.accepting = false;
    return this.closing ??= new Promise(resolve => {
      if (!this.running && !this.pending.length) { resolve(); return; }
      const finish = () => { clearTimeout(timer); this.onIdle = undefined; resolve(); };
      const timer = setTimeout(() => {
        if (this.pending.length) this.drop('shutdown', this.pending.splice(0).length);
        finish();
      }, aiLogDrainMs);
      this.onIdle = finish;
    });
  }
}
