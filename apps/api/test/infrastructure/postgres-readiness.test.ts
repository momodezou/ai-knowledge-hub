import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { createHttpRequest, mockClassProperty, restoreMocks } from '@midwayjs/mock';
import { describe, it } from 'mocha';
import { pingPostgres } from '../../src/infrastructure/database/postgres-readiness.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { LoginRedisProvider } from '../../src/infrastructure/redis/login-redis.provider.js';
import { getApp } from '../setup.js';

function packet(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

async function postgresStub() {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  let connections = 0;
  let available = false;
  let closed = Promise.withResolvers<void>();
  const server = createServer(socket => {
    connections += 1;
    sockets.add(socket);
    socket.once('close', () => { sockets.delete(socket); closed.resolve(); });
    let pending = Buffer.alloc(0);
    let started = false;
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      const offset = started ? 1 : 0;
      if (pending.length < 4 + offset) return;
      const length = pending.readInt32BE(offset) + offset;
      if (pending.length < length) return;
      const message = pending.subarray(0, length);
      pending = pending.subarray(length);
      if (!started) {
        started = true;
        socket.write(Buffer.concat([packet('R', Buffer.alloc(4)), packet('Z', Buffer.from('I'))]));
      } else if (message[0] === 'Q'.charCodeAt(0)) {
        queries.push(message.subarray(5, -1).toString());
        if (available) {
          const completed = ['BEGIN', 'SET', 'SELECT 1', 'COMMIT'].map(tag => packet('C', Buffer.from(tag + '\0')));
          socket.write(Buffer.concat([...completed, packet('Z', Buffer.from('I'))]));
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    queries,
    url: `postgresql://fixture:fixture@127.0.0.1:${(server.address() as AddressInfo).port}/fixture?sslmode=disable`,
    get connections() { return connections; },
    get openSockets() { return sockets.size; },
    connectionClosed: () => closed.promise,
    recover() { available = true; closed = Promise.withResolvers<void>(); },
    async stop() {
      sockets.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('PostgreSQL readiness using the pg driver with a local protocol double', () => {
  it('isolates an unanswered query and releases the socket before a fresh successful probe', async () => {
    const server = await postgresStub();
    const signal = new AbortController().signal;
    try {
      await assert.rejects(pingPostgres(server.url, signal, 100));
      await server.connectionClosed();
      assert.equal(server.openSockets, 0);
      assert.equal(server.queries.length, 1);
      assert.match(server.queries[0], /^BEGIN READ ONLY; SET LOCAL statement_timeout = 1500; SELECT 1; COMMIT$/);

      server.recover();
      await pingPostgres(server.url, signal, 1_000);
      await server.connectionClosed();
      assert.equal(server.connections, 2);
      assert.equal(server.openSockets, 0);
    } finally {
      await server.stop();
    }
  });

  it('returns HTTP 503 after both probe deadlines, then checks both dependencies again', async () => {
    const server = await postgresStub();
    const signal = new AbortController().signal;
    let redisCalls = 0;
    mockClassProperty(PrismaProvider, 'ping', () => pingPostgres(server.url, signal, 100));
    mockClassProperty(LoginRedisProvider, 'ping', async () => {
      redisCalls += 1;
      if (redisCalls === 1) {
        await new Promise(resolve => setTimeout(resolve, 75));
        throw new Error('Redis fixture deadline');
      }
    });
    try {
      const http = createHttpRequest(getApp());
      assert.equal((await http.get('/api/v1/health/ready')).status, 503);
      await server.connectionClosed();
      server.recover();
      assert.equal((await http.get('/api/v1/health/ready')).status, 200);
      assert.deepEqual([server.connections, redisCalls], [2, 2]);
    } finally {
      restoreMocks();
      await server.stop();
    }
  });
});
