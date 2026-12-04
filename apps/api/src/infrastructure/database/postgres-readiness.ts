import { Socket } from 'node:net';
import pg from 'pg';

const statementTimeoutMs = 1_500;
const probeTimeoutMs = 4_000;

export async function pingPostgres(connectionString: string, signal: AbortSignal, deadlineMs = probeTimeoutMs): Promise<void> {
  signal.throwIfAborted();
  const socket = new Socket();
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  const client = new pg.Client({
    connectionString, stream: () => socket, connectionTimeoutMillis: 2_000, query_timeout: 0,
  });
  // The driver emits connection errors as well as rejecting the pending query.
  client.on('error', () => {});
  const abort = () => socket.destroy(new Error('PostgreSQL readiness connection closed'));
  const deadline = setTimeout(abort, deadlineMs);
  signal.addEventListener('abort', abort, { once: true });
  try {
    await client.connect();
    // Keep SET LOCAL on the same backend even when the URL uses transaction pooling.
    await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${statementTimeoutMs}; SELECT 1; COMMIT`);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    // The socket is dedicated to this probe. Never return an unfinished query to a pool.
    socket.destroy();
    await closed;
  }
}
