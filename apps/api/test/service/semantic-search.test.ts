import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { DocumentSearchHit } from '@ai-knowledge-hub/shared';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';
import { EmbeddingError, type EmbeddingProvider } from '../../src/infrastructure/embedding/provider.js';
import { SemanticSearch } from '../../src/service/semantic-search.service.js';

const owner = 'owner-fixture';
const base = 'base-fixture';
const modelId = 'fixture:model';
const vector = Array<number>(1024).fill(1);
const query = { query: '自然语言查询', topK: 5 };
const open = () => new AbortController().signal;

function fixture() {
  const hit: DocumentSearchHit = {
    chunkId: 'chunk', documentId: 'document', documentTitle: 'Fixture', contentVersion: 2,
    position: 0, content: 'Fixture content', pageNumber: null, similarity: 0.8,
  };
  let archivedAt: Date | null = null;
  const valid = { owner, base, model: modelId, status: 'ready', current: 2, indexed: 2, deleted: false, archived: false };
  let index = { ...valid };
  const sql: Array<{ text: string; values: unknown[] }> = [];
  const db = {
    knowledgeBase: { async findUnique({ where }: { where: { id: string; ownerId: string } }) {
      return [base, 'other-base'].includes(where.id) && where.ownerId === owner ? { archivedAt } : null;
    } },
    async $queryRaw(statement: { text: string; values: unknown[] }) {
      sql.push(statement);
      const readingHits = statement.text.includes('AS similarity');
      const [id, userId, model] = readingHits ? statement.values.slice(1) : statement.values;
      const eligible = index.owner === userId && index.base === id && index.model === model &&
        index.status === 'ready' && index.current === hit.contentVersion && index.indexed === index.current &&
        !index.deleted && !index.archived;
      return readingHits ? eligible ? [hit] : [] : [{ present: eligible }];
    },
  };
  return {
    db: db as unknown as DatabaseClient, sql, hit,
    setIndex(change: Partial<typeof valid>) { index = { ...valid, ...change }; },
    archive() { archivedAt = new Date(); },
  };
}

function provider(embedQuery: EmbeddingProvider['embedQuery']): EmbeddingProvider {
  return { modelId, embedQuery, async embedBatch() { throw new Error('Unexpected document embedding'); } };
}

describe('Published chunk semantic retrieval', () => {
  it('validates resource access first and skips embedding when the version, owner, library or model cannot match', async () => {
    const f = fixture();
    const s = new SemanticSearch(f.db, provider(async () => { throw new Error('Unexpected model call'); }));
    await assert.rejects(s.search('other-user', base, query, open()), { code: 'KNOWLEDGE_BASE_NOT_FOUND' });
    assert.equal(f.sql.length, 0);
    for (const state of [
      { owner: 'other-user' }, { base: 'other-base' }, { model: 'fixture:previous-model' }, { current: 3, indexed: 3 },
      { indexed: 1 }, { status: 'queued' }, { status: 'failed' }, { deleted: true }, { archived: true },
    ]) {
      f.setIndex(state);
      assert.deepEqual(await s.search(owner, base, query, open()), { items: [] });
    }
    f.setIndex({});
    assert.deepEqual(await s.search(owner, 'other-base', query, open()), { items: [] });
    await assert.rejects(new SemanticSearch(f.db).search(owner, base, query, open()), { code: 'DOCUMENT_INDEX_UNAVAILABLE' });
    f.archive();
    await assert.rejects(s.search(owner, base, query, open()), { code: 'KNOWLEDGE_BASE_ARCHIVED' });
  });

  it('binds filters and vectors and applies the same eligibility conditions after embedding', async () => {
    const f = fixture();
    let updateDuringEmbedding = false;
    const s = new SemanticSearch(f.db, provider(async value => {
      assert.equal(value, query.query);
      if (updateDuringEmbedding) f.setIndex({ current: 3, status: 'queued' });
      return vector;
    }));
    assert.deepEqual(await s.search(owner, base, query, open()), { items: [f.hit] });
    const [exists, hits] = f.sql;
    for (const clause of [
      'c.content_version = d.content_version', 'b.owner_id = d.owner_id', 'b.archived_at IS NULL',
      'd.deleted_at IS NULL', "d.status = 'ready'", 'd.indexed_version = d.content_version', 'c.embedding_model =',
    ]) {
      assert.ok(exists.text.includes(clause));
      assert.ok(hits.text.includes(clause));
    }
    assert.match(hits.text, /ORDER BY \(c\.embedding <=> \$\d+::vector\(1024\)\) ASC, c\.id ASC LIMIT \$\d+/);
    assert.deepEqual(hits.values, [JSON.stringify(vector), base, owner, modelId, JSON.stringify(vector), 5]);
    assert.ok(!hits.text.includes(query.query) && !hits.text.includes(JSON.stringify(vector)));
    updateDuringEmbedding = true;
    assert.deepEqual(await s.search(owner, base, query, open()), { items: [] });
  });

  it('bounds concurrent model calls, releases slots on errors and propagates cancellation', async () => {
    const f = fixture();
    const pending: Array<(vector: number[]) => void> = [];
    const s = new SemanticSearch(f.db, provider(() => new Promise(resolve => { pending.push(resolve); })));
    const accepted = [0, 1, 2, 3].map(() => s.search(owner, base, query, open()));
    await assert.rejects(s.search(owner, base, query, open()), { code: 'RATE_LIMITED' });
    assert.equal(pending.length, 4);
    for (const resolve of pending) resolve(vector);
    await Promise.all(accepted);
    const control = new AbortController();
    const cancellable = new SemanticSearch(f.db, provider(async (_query, signal) => {
      assert.equal(signal, control.signal);
      control.abort();
      throw new EmbeddingError('aborted');
    }));
    await assert.rejects(cancellable.search(owner, base, query, control.signal), { code: 'EMBEDDING_SEARCH_TIMEOUT' });
    let calls = 0;
    const failing = new SemanticSearch(f.db, provider(async () => {
      if (++calls === 1) throw new EmbeddingError('timeout');
      return vector;
    }));
    await assert.rejects(failing.search(owner, base, query, open()), { code: 'EMBEDDING_SEARCH_TIMEOUT' });
    assert.deepEqual(await failing.search(owner, base, query, open()), { items: [f.hit] });
  });
});
