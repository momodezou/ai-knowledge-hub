import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { after, before, describe, it } from 'mocha';
import type {
  AdminAuditEntry, AdminStatistics, AdminUser, Conversation, ConversationMessage, ConversationStreamEvents,
  DocumentListResponse, DocumentTask, KnowledgeBase, KnowledgeBaseListResponse, KnowledgeBaseSearchResponse,
  MarkdownContentResponse, MarkdownWriteResponse, PageResponse, StatisticsOverview,
} from '@ai-knowledge-hub/shared';
import { readEventStream } from '@ai-knowledge-hub/shared/sse';
import { ApiError } from '../../src/errors/api-error.js';
import { EmbeddingError } from '../../src/infrastructure/embedding/provider.js';
import { fixturePassword, startOfflineApp, sustainedQuestion } from './offline-app.js';

interface Session { cookie: string; csrfToken: string }
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const question = '示例传感器会怎样？';
const source = '# 示例传感器\n\n温度超过阈值时，示例传感器会变为紫色。';
const privateText = '任务十三乙方私人记录';

describe('Task 13 offline HTTP regression', function () {
  this.timeout(45_000);
  let app: Awaited<ReturnType<typeof startOfflineApp>>;
  let a: Session, b: Session, admin: Session;
  let baseA: KnowledgeBase, baseB: KnowledgeBase;
  let document: MarkdownWriteResponse, revision: MarkdownWriteResponse, other: MarkdownWriteResponse;

  function request(method: Method, path: string, session?: Session, input?: unknown, options: {
    raw?: string | Uint8Array<ArrayBuffer>; signal?: AbortSignal;
  } = {}) {
    const headers = new Headers({ Origin: app.origin });
    if (session) {
      headers.set('Cookie', session.cookie);
      headers.set('X-CSRF-Token', session.csrfToken);
    }
    const body = options.raw ?? (input === undefined ? undefined : JSON.stringify(input));
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return fetch(`${app.origin}/api/v1${path}`, { method, headers, body,
      signal: options.signal ?? AbortSignal.timeout(15_000) });
  }

  async function success<T>(response: Promise<Response> | Response, status = 200) {
    const res = await response;
    assert.equal(res.status, status, new URL(res.url).pathname);
    const body = await res.json() as { data: T; requestId: string };
    assert.match(body.requestId, uuid);
    return body.data;
  }

  async function failure(response: Promise<Response>, code: ApiError['code']) {
    const expected = new ApiError(code);
    const res = await response;
    assert.equal(res.status, expected.status, new URL(res.url).pathname);
    const body = await res.json() as { error: { code: string; message: string }; requestId: string };
    assert.equal(body.error.code, code);
    assert.equal(body.error.message, expected.publicMessage);
    assert.match(body.requestId, uuid);
    return body;
  }

  async function login(index: number): Promise<Session> {
    const user = app.subjects[index];
    const res = await request('POST', '/auth/login', undefined, { email: user.email, password: fixturePassword });
    const [cookie] = res.headers.getSetCookie();
    assert.match(cookie ?? '', /HttpOnly/i);
    const login = await success<{ csrfToken: string; user: { id: string } }>(res);
    assert.equal(login.user.id, user.id);
    const session = { cookie: cookie.split(';')[0], csrfToken: login.csrfToken };
    const restored = await success<typeof login>(request('GET', '/auth/me', session));
    assert.deepEqual(restored, login);
    return session;
  }

  function createBase(session: Session, name: string) {
    return success<KnowledgeBase>(request('POST', '/knowledge-bases', session, { name }), 201);
  }

  function createDocument(session: Session, base: KnowledgeBase, title: string, content: string) {
    return success<MarkdownWriteResponse>(request('POST', `/knowledge-bases/${base.id}/documents/markdown`, session,
      { title, content }), 201);
  }

  function conversation(session: Session, base: KnowledgeBase) {
    return success<Conversation>(request('POST', `/knowledge-bases/${base.id}/conversations`, session, {}), 201);
  }

  async function* frames(response: Promise<Response>, signal = AbortSignal.timeout(12_000)) {
    const res = await response;
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.ok(res.body);
    for await (const event of readEventStream(res.body, signal)) {
      yield { event: event.event, data: JSON.parse(event.data) as unknown };
    }
  }

  async function stream(thread: string, content: string, clientMessageId = randomUUID()) {
    const events = await Array.fromAsync(frames(request('POST', `/conversations/${thread}/messages/stream`, a,
      { content, clientMessageId })));
    const start = events[0].data as ConversationStreamEvents['message.start'];
    assert.equal(events[0].event, 'message.start');
    assert.match(start.requestId, uuid);
    const end = events.at(-1)!;
    const terminal = end.data as ConversationStreamEvents['message.done'] | ConversationStreamEvents['message.error'];
    assert.equal(terminal.requestId, start.requestId);
    return { events, start, end };
  }

  before(async () => {
    app = await startOfflineApp();
    [a, b, admin] = await Promise.all([login(0), login(1), login(2)]);
    baseA = await createBase(a, 'Task 13 A');
    baseB = await createBase(b, 'Task 13 B');
    document = await createDocument(a, baseA, '示例传感器', '# 旧版\n\n示例传感器不发光。');
    other = await createDocument(b, baseB, '私人文档', privateText);
    const owner = app.subjects[0].id;
    await app.index(owner, document.taskId);
    revision = await success<MarkdownWriteResponse>(request('PATCH', `/documents/${document.id}/content`, a,
      { content: source, expectedContentVersion: 1 }));
    await app.index(owner, revision.taskId);
    await app.index(app.subjects[1].id, other.taskId);
  });

  after(async () => { await app?.close(); });

  it('publishes a new Markdown version atomically and scopes knowledge, documents, tasks, search, and statistics', async () => {
    await failure(request('PATCH', `/documents/${document.id}/content`, a,
      { content: source, expectedContentVersion: 1 }), 'DOCUMENT_VERSION_CONFLICT');
    const current = await success<MarkdownContentResponse>(request('GET', `/documents/${document.id}/content`, a));
    assert.deepEqual([current.contentVersion, current.indexedVersion, current.status, current.content], [2, 2, 'ready', source]);
    const chunks = await app.db.documentChunk.findMany({ where: { documentId: document.id } });
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].contentVersion, 2);
    assert.equal((await success<DocumentTask>(request('GET', `/tasks/${revision.taskId}`, a))).status, 'succeeded');

    const denied: [Method, string, ApiError['code'], unknown?][] = [
      ['GET', `/knowledge-bases/${baseA.id}`, 'KNOWLEDGE_BASE_NOT_FOUND'],
      ['PATCH', `/knowledge-bases/${baseA.id}`, 'KNOWLEDGE_BASE_NOT_FOUND', { name: 'changed' }],
      ['PATCH', `/knowledge-bases/${baseA.id}`, 'KNOWLEDGE_BASE_NOT_FOUND', { archive: true }],
      ['GET', `/knowledge-bases/${baseA.id}/documents`, 'KNOWLEDGE_BASE_NOT_FOUND'],
      ['POST', `/knowledge-bases/${baseA.id}/documents/markdown`, 'KNOWLEDGE_BASE_NOT_FOUND', { title: 'new', content: 'private' }],
      ['GET', `/documents/${document.id}`, 'DOCUMENT_NOT_FOUND'],
      ['GET', `/documents/${document.id}/content`, 'DOCUMENT_NOT_FOUND'],
      ['PATCH', `/documents/${document.id}/content`, 'DOCUMENT_NOT_FOUND', { content: privateText, expectedContentVersion: 2 }],
      ['DELETE', `/documents/${document.id}`, 'DOCUMENT_NOT_FOUND'],
      ['POST', `/documents/${document.id}/retry`, 'DOCUMENT_NOT_FOUND'],
      ['GET', `/tasks/${revision.taskId}`, 'TASK_NOT_FOUND'],
      ['POST', `/knowledge-bases/${baseA.id}/search`, 'KNOWLEDGE_BASE_NOT_FOUND', { query: question }],
    ];
    for (const [method, path, code, input] of denied) await failure(request(method, path, b, input), code);
    assert.deepEqual((await success<KnowledgeBaseListResponse>(request('GET', '/knowledge-bases', b))).items.map(item => item.id), [baseB.id]);
    assert.deepEqual((await success<DocumentListResponse>(request('GET', `/knowledge-bases/${baseB.id}/documents`, b)))
      .items.map(item => item.id), [other.id]);
    const search = async (session: Session, baseId: string) => (await success<KnowledgeBaseSearchResponse>(
      request('POST', `/knowledge-bases/${baseId}/search`, session, { query: question, topK: 5 }))).items;
    const hits = await search(a, baseA.id);
    assert.deepEqual(hits.map(hit => [hit.documentId, hit.contentVersion]), [[document.id, 2]]);
    assert.ok(hits[0].content.includes('紫色') && hits[0].similarity > 0);
    assert.deepEqual((await search(b, baseB.id)).map(hit => hit.documentId), [other.id]);
    assert.deepEqual(await success(request('GET', `/documents/${document.id}/content`, a)), current);
    assert.equal((await success<KnowledgeBase>(request('GET', `/knowledge-bases/${baseA.id}`, a))).archivedAt, null);
    const stats = await success<StatisticsOverview>(request('GET', '/stats/overview', b));
    assert.deepEqual([stats.knowledgeBaseCount, stats.documentCount, stats.documentStatusCounts.ready], [1, 1, 1]);
  });

  it('streams answers, preserves citations and follow-up history, and rejects cross-owner and duplicate requests', async () => {
    const thread = await conversation(a, baseA);
    const path = `/conversations/${thread.id}`;
    await failure(request('GET', `/knowledge-bases/${baseA.id}/conversations`, b), 'KNOWLEDGE_BASE_NOT_FOUND');
    await failure(request('GET', path, b), 'CONVERSATION_NOT_FOUND');
    await failure(request('GET', `${path}/messages`, b), 'CONVERSATION_NOT_FOUND');
    await failure(request('POST', `${path}/messages/stream`, b, { content: question, clientMessageId: randomUUID() }), 'CONVERSATION_NOT_FOUND');
    const duplicateId = randomUUID();
    const first = await stream(thread.id, question, duplicateId);
    assert.equal(first.end.event, 'message.done');
    assert.ok(first.events.some(event => event.event === 'message.delta'));
    const finished = first.end.data as ConversationStreamEvents['message.done'];
    assert.equal(finished.assistantMessage.id, first.start.assistantMessage.id);
    assert.match(finished.assistantMessage.content ?? '', /紫色/);
    assert.deepEqual(finished.assistantMessage.citations.map(citation =>
      [citation.sourceDocumentId, citation.sourceContentVersion, citation.sourceStatus]), [[document.id, 2, 'current']]);
    await failure(request('POST', `${path}/messages`, a, { content: question, clientMessageId: duplicateId }), 'MESSAGE_ALREADY_SUBMITTED');
    await failure(request('POST', `${path}/messages/stream`, a, { content: question, clientMessageId: duplicateId }), 'MESSAGE_ALREADY_SUBMITTED');
    const followup = await stream(thread.id, '再解释一下示例传感器');
    assert.equal(followup.end.event, 'message.done');
    const history = await success<PageResponse<ConversationMessage>>(request('GET', `${path}/messages`, a));
    assert.equal(history.items.length, 4);
    assert.deepEqual(history.items.find(message => message.id === finished.assistantMessage.id)?.citations, finished.assistantMessage.citations);
    assert.equal((await success<StatisticsOverview>(request('GET', '/stats/overview', b))).questionCount, 0);

    const empty = await conversation(a, await createBase(a, '没有索引内容'));
    const noEvidence = await stream(empty.id, question);
    assert.equal(noEvidence.end.event, 'message.done');
    const insufficient = (noEvidence.end.data as ConversationStreamEvents['message.done']).assistantMessage;
    assert.match(insufficient.content ?? '', /依据不足|资料不足|缺少可用依据/);
    assert.equal(insufficient.citations.length, 0);
  });

  it('cancels an interrupted SSE turn and persists the cancellation', async () => {
    const thread = await conversation(a, baseA);
    const control = new AbortController();
    const path = `/conversations/${thread.id}/messages`;
    const response = request('POST', `${path}/stream`, a, { content: sustainedQuestion, clientMessageId: randomUUID() }, { signal: control.signal });
    let assistantId: string | undefined;
    try {
      for await (const event of frames(response)) {
        if (event.event === 'message.start') assistantId = (event.data as ConversationStreamEvents['message.start']).assistantMessage.id;
        if (event.event === 'message.delta') break;
      }
    } finally {
      control.abort();
    }
    assert.ok(assistantId);
    const deadline = Date.now() + 5_000;
    let cancelled: ConversationMessage | undefined;
    do {
      cancelled = (await success<PageResponse<ConversationMessage>>(request('GET', path, a)))
        .items.find(item => item.id === assistantId && item.status === 'cancelled');
      if (!cancelled) await wait(50);
    } while (!cancelled && Date.now() < deadline);
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(app.cancelled(), 1);
  });

  it('rejects malformed JSON and input boundaries with safe messages and request IDs', async () => {
    const documentPath = `/knowledge-bases/${baseA.id}/documents/markdown`;
    const thread = await conversation(a, baseA);
    const invalid: [Method, string, unknown?][] = [
      ['POST', '/knowledge-bases', {}], ['POST', '/knowledge-bases', { name: 'test', unexpected: true }],
      ['POST', '/knowledge-bases', { name: 12 }], ['POST', '/knowledge-bases', { name: '  ' }],
      ['POST', '/knowledge-bases', { name: 'x'.repeat(501) }], ['GET', '/documents/invalid-uuid'],
      ['GET', '/knowledge-bases?cursor=invalid'], ['GET', '/stats/activity?from=2026-12-10&to=2026-12-01'],
      ['GET', '/stats/activity?from=2026-02-30&to=2026-12-09'],
      ['POST', `/knowledge-bases/${baseA.id}/search`, { query: '', topK: 0 }],
      ['POST', `/knowledge-bases/${baseA.id}/search`, { query: question, topK: '1' }],
      ['POST', `/conversations/${thread.id}/messages`, { content: '问'.repeat(501), clientMessageId: randomUUID() }],
      ['POST', `/conversations/${thread.id}/messages/stream`, { content: question, clientMessageId: 'invalid' }],
    ];
    for (const [method, path, input] of invalid) await failure(request(method, path, a, input), 'VALIDATION_ERROR');
    await failure(request('POST', documentPath, a, undefined, { raw: '{"title":"broken"' }), 'VALIDATION_ERROR');
    const badEncoding = new Uint8Array(Buffer.concat([Buffer.from('{"title":"invalid","content":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]));
    await failure(request('POST', documentPath, a, undefined, { raw: badEncoding }), 'VALIDATION_ERROR');
    await failure(request('POST', documentPath, a, { title: 'large', content: 'x'.repeat(600_000) }), 'PAYLOAD_TOO_LARGE');
    await failure(request('POST', '/knowledge-bases', a, undefined, { raw: '{"name":"broken"' }), 'VALIDATION_ERROR');
    const badName = new Uint8Array([...Buffer.from('{"name":"'), 0xc3, 0x28, ...Buffer.from('"}')]);
    await failure(request('POST', '/knowledge-bases', a, undefined, { raw: badName }), 'VALIDATION_ERROR');
    await failure(request('PATCH', `/knowledge-bases/${baseA.id}`, a, undefined, { raw: badName }), 'VALIDATION_ERROR');
    const oversized = ' '.repeat(1024 * 1024 + 1);
    await failure(request('POST', '/knowledge-bases', a, undefined, { raw: oversized }), 'PAYLOAD_TOO_LARGE');
    await failure(request('POST', '/parser-test-unregistered', a, undefined, { raw: '{"name":"broken"' }), 'VALIDATION_ERROR');
    await failure(request('POST', '/parser-test-unregistered', a, undefined, { raw: oversized }), 'PAYLOAD_TOO_LARGE');
  });

  it('restricts administration, records the operator, and revokes only the targeted session', async () => {
    for (const path of ['/admin/stats', '/admin/users', '/admin/tasks', '/admin/audit-logs']) {
      await failure(request('GET', path, a), 'ADMIN_REQUIRED');
    }
    const target = app.subjects[1].id;
    await failure(request('PATCH', `/admin/users/${target}`, a, { status: 'disabled' }), 'ADMIN_REQUIRED');
    const stats = await success<AdminStatistics>(request('GET', '/admin/stats', admin));
    assert.equal(stats.userCount, 3);
    const users = await success<PageResponse<AdminUser>>(request('GET', '/admin/users?search=reader-b', admin));
    assert.deepEqual(users.items.map(user => user.id), [target]);
    await success(request('GET', '/admin/tasks', admin));
    await failure(request('PATCH', `/admin/users/${app.subjects[2].id}`, admin, { status: 'disabled' }), 'LAST_ACTIVE_ADMIN');
    await success(request('PATCH', `/admin/users/${target}`, admin, { status: 'disabled' }));
    const audit = await success<PageResponse<AdminAuditEntry>>(request('GET', '/admin/audit-logs', admin));
    assert.ok(audit.items.some(entry => entry.action === 'disable_user' && entry.targetId === target && entry.actorId === app.subjects[2].id));
    await failure(request('GET', '/auth/me', b), 'UNAUTHENTICATED');
    await success(request('GET', '/auth/me', a));
  });

  it('redacts synthetic credentials, private text, and upstream failures from HTTP, SSE, and application logs', async () => {
    const markers = ['fixture-api-key-task13', 'postgresql://fixture:private@127.0.0.1/db', 'rediss://fixture:private@127.0.0.1:1',
      a.cookie, a.cookie.slice(a.cookie.indexOf('=') + 1), a.csrfToken, fixturePassword, source, privateText,
      'private-rag-prompt-task13', 'raw-upstream-payload-task13'];
    const searchPath = `/knowledge-bases/${baseA.id}/search`;
    const thread = await conversation(a, baseA);
    const searchError = new EmbeddingError('timeout');
    searchError.message = markers.join('\n');
    const from = app.logs.length;
    try {
      app.failEmbedding(searchError);
      const http = await failure(request('POST', searchPath, a, { query: question }), 'EMBEDDING_SEARCH_TIMEOUT');
      app.failEmbedding(new EmbeddingError('invalid_response'));
      const invalid = await failure(request('POST', searchPath, a, { query: question }), 'EMBEDDING_SEARCH_FAILED');
      app.failEmbedding();
      app.failChat(new Error(markers.join('\n')));
      const sse = await stream(thread.id, question);
      assert.equal(sse.end.event, 'message.error');
      const error = sse.end.data as ConversationStreamEvents['message.error'];
      assert.equal(error.code, 'RAG_GENERATION_FAILED');
      assert.equal(error.message, new ApiError('RAG_GENERATION_FAILED').publicMessage);
      assert.equal(error.assistantMessageId, sse.start.assistantMessage.id);
      const logs = JSON.stringify(app.logs.slice(from));
      assert.ok(logs.includes(http.requestId));
      assert.ok(logs.includes(error.requestId));
      const surface = JSON.stringify([http, invalid, sse.events, app.logs.slice(from)]);
      for (const marker of markers) assert.ok(!surface.includes(JSON.stringify(marker).slice(1, -1)), 'Sensitive fixture leaked');
    } finally {
      app.failEmbedding();
      app.failChat();
    }
  });
});
