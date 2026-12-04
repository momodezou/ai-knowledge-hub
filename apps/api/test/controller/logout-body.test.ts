import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { createHttpRequest } from '@midwayjs/mock';
import { describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { sendChunkedRequest } from '../http-chunks.js';
import { getApp } from '../setup.js';

const path = '/api/v1/auth/logout';
const trackedEvents = ['data', 'end', 'error', 'aborted'] as const;

async function observeLogout() {
  const app = getApp().callback();
  const reading = Promise.withResolvers<{
    incoming: IncomingMessage;
    initial: Map<string, Function[]>;
    socketClosed: Promise<unknown>;
  }>();
  const handled = Promise.withResolvers<void>();
  const server = createServer((incoming, res) => {
    const initial = new Map(trackedEvents.map(event => [event, incoming.listeners(event)]));
    const socketClosed = new Promise<void>(resolve => incoming.socket.once('close', () => resolve()));
    const onListener = (event: string) => {
      if (event === 'aborted') {
        incoming.off('newListener', onListener);
        reading.resolve({ incoming, initial, socketClosed });
      }
    };
    incoming.on('newListener', onListener);
    void Promise.resolve(app(incoming, res)).then(handled.resolve, handled.reject);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = Promise.withResolvers<{ status: number; text: string } | undefined>();
  const client = request({
    hostname: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method: 'POST',
    headers: { Origin: appEnv.appOrigin, 'Transfer-Encoding': 'chunked', Connection: 'keep-alive' },
  }, incoming => {
    let text = '';
    incoming.setEncoding('utf8');
    incoming.on('data', chunk => { text += chunk; });
    incoming.once('end', () => response.resolve({ status: incoming.statusCode!, text }));
    incoming.once('error', response.reject);
  });
  client.on('error', () => response.resolve(undefined));
  const deadline = setTimeout(() => client.destroy(), 7_000);
  client.write('x');
  return {
    client, response: response.promise,
    async observeReader() {
      const { incoming, initial, socketClosed } = await reading.promise;
      const attached = trackedEvents.map(event =>
        [event, incoming.listeners(event).filter(listener => !initial.get(event)?.includes(listener))] as const);
      assert.ok(attached.every(([, listeners]) => listeners.length > 0));
      return async () => {
        await handled.promise;
        await socketClosed;
        for (const [event, listeners] of attached) {
          for (const listener of listeners) {
            assert.ok(!incoming.listeners(event).includes(listener), `Retained logout ${event} listener`);
          }
        }
        assert.equal(incoming.socket.destroyed, true);
      };
    },
    async close() {
      clearTimeout(deadline);
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('Logout request body (offline HTTP)', () => {
  it('allows an empty chunked request and clears the session cookie', async () => {
    const response = await sendChunkedRequest(path, []);
    assert.equal(response.status, 204);
    assert.equal(response.text, '');
    assert.match(String(response.headers['set-cookie']), /max-age=0/i);
  });

  it('rejects a nonempty chunked request as a validation error', async () => {
    const response = await sendChunkedRequest(path, [Buffer.from('x')]);
    assert.equal(response.status, 400);
    assert.deepEqual(JSON.parse(response.text).error.details, [{ field: 'body', reason: 'unexpected_body' }]);
    assert.equal(response.headers['set-cookie'], undefined);
  });

  it('rejects a declared body over 8 KiB with 413', async () => {
    const response = await createHttpRequest(getApp()).post(path).set('Origin', appEnv.appOrigin)
      .type('text/plain').send('x'.repeat(8_193));
    assert.equal(response.status, 413);
    assert.equal(response.body.error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(response.headers['connection'], 'close');
  });

  it('enforces the full byte limit on chunked bodies, even if the client has not ended the request', async () => {
    const oneChunk = Buffer.alloc(4_096, 'x');
    assert.equal((await sendChunkedRequest(path, [oneChunk, oneChunk])).status, 400);
    const response = await sendChunkedRequest(path, [oneChunk, oneChunk, Buffer.from('x')], { end: false });
    assert.equal(response.status, 413);
    assert.equal(JSON.parse(response.text).error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(response.headers['connection'], 'close');
    assert.equal(response.headers['set-cookie'], undefined);
  });

  it('bounds continuous small chunks by an absolute deadline and releases the socket and listeners', async function () {
    this.timeout(8_000);
    const started = performance.now();
    const fixture = await observeLogout();
    let written = 0;
    const timer = setInterval(() => {
      if (!fixture.client.destroyed) {
        fixture.client.write('x');
        written += 1;
      }
    }, 100);
    try {
      const assertReleased = await fixture.observeReader();
      const response = await fixture.response;
      assert.equal(response?.status, 400);
      assert.equal(JSON.parse(response.text).error.code, 'VALIDATION_ERROR');
      assert.ok(written > 10 && performance.now() - started < 6_800);
      await assertReleased();
    } finally {
      clearInterval(timer);
      await fixture.close();
    }
  });

  it('removes logout body listeners and ends handling when the client aborts', async () => {
    const fixture = await observeLogout();
    try {
      const assertReleased = await fixture.observeReader();
      fixture.client.destroy();
      await assertReleased();
      assert.equal(await fixture.response, undefined);
    } finally {
      await fixture.close();
    }
  });
});
