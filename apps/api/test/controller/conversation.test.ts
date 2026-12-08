import assert from 'node:assert/strict';
import { createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { ApiError } from '../../src/errors/api-error.js';
import { ConversationService } from '../../src/service/conversation.service.js';
import { RagService } from '../../src/service/rag.service.js';
import { SessionService } from '../../src/service/session.service.js';
import { createCsrfToken, createSessionToken } from '../../src/utils/session-token.js';
import { getApp } from '../setup.js';

describe('Conversation HTTP contract', () => {
  const account = { id: randomUUID(), email: 'fixture@example.invalid', role: 'user', status: 'active', createdAt: new Date() };
  const session = { id: randomUUID(), user: account, expiresAt: new Date(Date.now() + 60_000), revokedAt: null };
  const token = createSessionToken();
  const id = randomUUID();
  const messages = '/api/v1/conversations/' + id + '/messages';
  const cookie = 'ak_hub_session=' + token;
  const http = () => createHttpRequest(getApp());
  const write = (path: string) => http().post(path).set('Cookie', cookie)
    .set('Origin', appEnv.appOrigin).set('X-CSRF-Token', createCsrfToken(session.id));

  beforeEach(() => {
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    mockClassProperty(SessionService, 'authenticate', async (value?: string) => value === token ? session : null);
  });
  afterEach(() => restoreMocks());

  it('protects JSON writes with Session, Origin and CSRF and marks business responses no-store', async () => {
    let called = 0;
    mockClassProperty(RagService, 'ask', async () => { called += 1; });
    const input = { content: 'Offline question', clientMessageId: randomUUID() };
    for (const path of [messages, messages + '/stream']) {
      const anonymous = await http().post(path).send(input).expect(401);
      assert.equal(anonymous.headers['cache-control'], 'no-store');
      await http().post(path).set('Cookie', cookie).set('Origin', 'https://example.invalid').send(input).expect(403);
      await http().post(path).set('Cookie', cookie).set('Origin', appEnv.appOrigin).send(input).expect(403);
      await write(path).send({ ...input, content: '😀'.repeat(501) }).expect(400);
      await write(path).send({ ...input, content: 'x'.repeat(9000) }).expect(413);
      await write(path).set('Content-Type', 'text/plain').send('ignored').expect(415);
    }
    assert.equal(called, 0);
  });

  it('passes owner, normalized question and signal to core and restores by client ID', async () => {
    const clientMessageId = randomUUID();
    const userMessage = { id: randomUUID(), content: 'Offline question', status: 'completed', clientMessageId };
    const assistantMessage = { id: randomUUID(), content: 'Answer [1]', status: 'completed', citations: [] };
    mockClassProperty(RagService, 'ask', async (owner: string, conversationId: string, value: unknown, abort: AbortSignal) => {
      assert.equal(owner, account.id);
      assert.equal(conversationId, id);
      assert.deepEqual(value, { content: userMessage.content, clientMessageId });
      assert.equal(abort.aborted, false);
      return { userMessage, assistantMessage };
    });
    mockClassProperty(ConversationService, 'messages', async (owner: string, conversationId: string, options: { clientMessageId: string }) => {
      assert.equal(owner, account.id);
      assert.equal(conversationId, id);
      assert.equal(options.clientMessageId, clientMessageId);
      return { items: [userMessage, assistantMessage], nextCursor: null };
    });
    const asked = await write(messages).send({ content: ' Offline question ', clientMessageId }).expect(201);
    assert.deepEqual(asked.body.data, { userMessage, assistantMessage });
    assert.ok(asked.body.requestId);
    const history = await http().get(messages).set('Cookie', cookie).query({ clientMessageId }).expect(200);
    assert.equal(history.headers['cache-control'], 'no-store');
    assert.deepEqual(history.body.data.items, [userMessage, assistantMessage]);
    await http().get(messages).set('Cookie', cookie).query({ clientMessageId, limit: 1 }).expect(400);
  });

  it('returns a safe 503 for unavailable generation', async () => {
    mockClassProperty(RagService, 'ask', async () => { throw new ApiError('RAG_UNAVAILABLE'); });
    const response = await write(messages).send({ content: 'Offline question', clientMessageId: randomUUID() }).expect(503);
    assert.equal(response.body.error.code, 'RAG_UNAVAILABLE');
    assert.equal(response.headers['cache-control'], 'no-store');
  });
});
