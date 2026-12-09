import assert from 'node:assert/strict';
import { createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { appEnv } from '../../src/config/env.js';
import type { ChatCompletionProvider } from '../../src/infrastructure/chat-completion/provider.js';
import { createPrismaClient } from '../../src/infrastructure/database/prisma.factory.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { type DocumentJob } from '../../src/infrastructure/document-queue/handlers.js';
import { readEmbeddingConfig } from '../../src/infrastructure/embedding/config.js';
import { readChatCompletionConfig } from '../../src/infrastructure/chat-completion/config.js';
import { EmbeddingError, type EmbeddingProvider } from '../../src/infrastructure/embedding/provider.js';
import { LoginRateLimiter } from '../../src/service/login-rate-limiter.js';
import { RagEngine, RagService } from '../../src/service/rag.service.js';
import { RagState } from '../../src/service/rag-state.js';
import { SemanticSearch, SemanticSearchService } from '../../src/service/semantic-search.service.js';
import { hashPassword } from '../../src/utils/password-hash.js';
import { OutboxDispatcher } from '../../src/worker/dispatcher.js';
import { DocumentProcessor } from '../../src/worker/document-processor.js';
import { OutboxStore } from '../../src/worker/outbox-store.js';
import { createDocumentHandlers } from '../../src/worker/reindex-document.js';
import { TaskStore } from '../../src/worker/task-store.js';
import { getApp } from '../setup.js';

export const fixturePassword = 'Task13 fixture password 67!';
export const answer = '示例传感器会变为紫色 [1]';
export const sustainedQuestion = '请持续回答';
const embeddings = Array.from({ length: 1024 }, (_, index) => Number(index === 0));
const completion = { content: JSON.stringify({ kind: 'answer', answer }), model: 'fixture',
  usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } };

export async function startOfflineApp(serveWeb?: RequestListener) {
  assert.equal(appEnv.nodeEnv, 'test');
  const postgres = await PGlite.create({ extensions: { vector } });
  const socket = new PGLiteSocketServer({ db: postgres, host: '127.0.0.1', port: 0 });
  const callback = getApp().callback();
  const server = createServer((request, response) => {
    if (serveWeb && !request.url?.startsWith('/api/')) serveWeb(request, response);
    else void callback(request, response);
  });
  let db: ReturnType<typeof createPrismaClient> | undefined;
  async function close() {
    try {
      if (server.listening) await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    } finally {
      restoreMocks();
      try { await db?.$disconnect(); }
      finally { try { await socket.stop(); } finally { await postgres.close(); } }
    }
  }

  try {
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    const directories = (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory());
    for (const name of directories.map(entry => entry.name).sort()) {
      await postgres.exec(await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'));
    }
    await socket.start();
    const client = db = createPrismaClient({ databaseUrl: `postgresql://postgres@${socket.getServerConn()}/postgres`, pool: { max: 1 } });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const config = readEmbeddingConfig({ EMBEDDING_API_KEY: 'offline_fixture' });
    const chatConfig = readChatCompletionConfig({ LLM_API_KEY: 'offline_fixture' });
    assert.ok(config && chatConfig);
    mockProperty(appEnv, 'appOrigin', origin);
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    mockProperty(appEnv, 'databaseUrl', `postgresql://postgres@${socket.getServerConn()}/postgres`);
    mockProperty(appEnv, 'redisUrl', 'rediss://127.0.0.1:1');
    mockProperty(appEnv, 'documentQueueEnabled', true);
    mockProperty(appEnv, 'embedding', config);
    mockProperty(appEnv, 'chatCompletion', chatConfig);
    mockClassProperty(PrismaProvider, 'client', client);
    mockClassProperty(LoginRateLimiter, 'reserve', async () => undefined);
    mockClassProperty(LoginRateLimiter, 'release', async () => {});

    let embedFailure: unknown;
    let chatFailure: unknown;
    let sustainedStarted = false;
    let cancelled = 0;
    const provider: EmbeddingProvider = {
      modelId: 'fixture:embedding',
      async embedBatch(inputs) {
        if (embedFailure) throw embedFailure;
        return inputs.map(() => embeddings);
      },
      async embedQuery() { if (embedFailure) throw embedFailure; return embeddings; },
    };
    const chat: ChatCompletionProvider = {
      async complete() { if (chatFailure) throw chatFailure; return completion; },
      async stream(messages, signal, delta) {
        if (chatFailure) throw chatFailure;
        const first = completion.content.indexOf('紫色');
        delta(completion.content.slice(0, first));
        if (messages.at(-1)?.content.includes(sustainedQuestion)) {
          sustainedStarted = true;
          try { await wait(10_000, undefined, { signal }); }
          catch (error) { if (signal.aborted) cancelled++; throw error; }
        } else {
          await wait(75, undefined, { signal });
        }
        delta(completion.content.slice(first));
        return completion;
      },
    };
    const search = new SemanticSearch(client, provider);
    const engine = new RagEngine(new RagState(client), search.search.bind(search), () => ({ embeddingId: provider.modelId, chat }));
    mockClassProperty(SemanticSearchService, 'search', search.search.bind(search));
    mockClassProperty(RagService, 'ask', engine.ask.bind(engine));
    const logs: unknown[][] = [];
    const app = getApp();
    const createContext = app.createContext.bind(app);
    mockProperty(app, 'createContext', (...args: Parameters<typeof createContext>) => {
      const context = createContext(...args);
      let logger: typeof context.logger;
      Object.defineProperty(context, 'logger', {
        get() { return logger; },
        set(value: typeof context.logger) {
          logger = Object.create(value) as typeof context.logger;
          logger.warn = (...message: unknown[]) => { logs.push(message); };
          logger.error = (...message: unknown[]) => { logs.push(message); };
        },
      });
      return context;
    });
    for (const method of ['warn', 'error'] as const) mockProperty(app.getLogger(), method, (...args: unknown[]) => logs.push(args));

    const passwordHash = await hashPassword(fixturePassword);
    const now = new Date();
    const subjects = await Promise.all(['reader-a', 'reader-b', 'operator'].map(name => client.user.create({ data: {
      id: randomUUID(), email: `${name}@example.invalid`, passwordHash, role: name === 'operator' ? 'admin' : 'user',
      status: 'active', createdAt: now, updatedAt: now,
    } })));
    return { db: client, origin, subjects, logs, close,
      sustainedStarted: () => sustainedStarted,
      cancelled: () => cancelled,
      failEmbedding(error?: EmbeddingError) { embedFailure = error; },
      failChat(error?: Error) { chatFailure = error; },
      async index(ownerId: string, taskId: string) {
        const event = await client.outboxEvent.findUniqueOrThrow({ where: { taskId, task: { ownerId } } });
        const deliveries: DocumentJob[] = [];
        const store = new OutboxStore(client, { mode: 'isolated', ownerId, outboxEventIds: [event.id] });
        const dispatcher = new OutboxDispatcher(store, {
          async add(_type, job) { deliveries.push(job); }, async lookup() { return 'missing'; },
        }, ['reindex_document'], message => logs.push([message]));
        await dispatcher.runOnce();
        assert.equal(deliveries.length, 1);
        const processor = new DocumentProcessor(new TaskStore(client, ownerId), createDocumentHandlers(client, provider), message => logs.push([message]));
        await processor.process({ id: event.id, name: 'reindex_document', data: deliveries[0], attemptsMade: 0,
          opts: { attempts: 3 }, async moveToDelayed() { assert.fail('Unexpected execution lease deferral'); } });
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
