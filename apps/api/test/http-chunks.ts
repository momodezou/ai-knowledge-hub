import { createServer, request } from 'node:http';
import type { OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appEnv } from '../src/config/env.js';
import { getApp } from './setup.js';

export async function sendChunkedRequest(path: string, chunks: Buffer[], {
  end = true, timeout = 2_000, headers = {},
}: { end?: boolean; timeout?: number; headers?: OutgoingHttpHeaders } = {}) {
  const server = createServer(getApp().callback());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path, method: 'POST',
        headers: { Origin: appEnv.appOrigin, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked', ...headers },
      }, response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', part => { text += part; });
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, text }));
      });
      req.on('error', reject);
      req.setTimeout(timeout, () => req.destroy(new Error('Chunked test request timed out')));
      for (const chunk of chunks) {
        req.write(chunk);
      }
      if (end) req.end();
    });
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  }
}
