import { env } from 'cloudflare:test';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { registerSaveNote } from '../../src/mcp/tools/save-note.js';
import { registerRecall } from '../../src/mcp/tools/recall.js';

const E = env as any;
const AUTH = { email: 'test@example.com', loggedInAt: 0 };
// PAT full sem escopo private: não enxerga nota privada.
const PAT_NO_PRIVATE = { email: 'pat@x', loggedInAt: 0, scopes: 'full', keyId: 'key_pat1' } as any;

function fakeAI() {
  return { run: vi.fn(async () => ({ data: [Array(1024).fill(0.1)] })) };
}
function fakeVectorize() {
  return { upsert: vi.fn(async () => ({})), query: vi.fn(async () => ({ matches: [] })) };
}
function makeServer() {
  const registered: Record<string, any> = {};
  const server: any = { registerTool: (name: string, _meta: any, handler: any) => { registered[name] = handler; } };
  return { server, registered };
}
function payload(r: any): any {
  return JSON.parse(r.content[0].text);
}

describe('recall: aviso de busca fraca', () => {
  let idVec: string;

  beforeEach(async () => {
    E.AI = fakeAI();
    E.VECTORIZE = fakeVectorize();
    await runMigrations(E);
    await E.DB.prepare('DELETE FROM edges').run();
    await E.DB.prepare('DELETE FROM similar_edges').run();
    await E.DB.prepare('DELETE FROM tags').run();
    await E.DB.prepare('DELETE FROM notes').run();

    const { server, registered } = makeServer();
    registerSaveNote(server, E, AUTH);
    const a = await registered.save_note({
      title: 'Nota vetorial de referencia',
      body: 'corpo da nota vetorial',
      tldr: 'conceito que o indice vetorial conhece bem',
      domains: ['operations'],
      kind: 'concept',
    });
    idVec = payload(a).id;
    await registered.save_note({
      title: 'Nota xyzzykeyword de texto',
      body: 'corpo da nota de texto',
      tldr: 'conceito achavel so por xyzzykeyword no fts',
      domains: ['sales'],
      kind: 'concept',
    });
  });

  async function run(query: string, score: number | null, extra: Record<string, unknown> = {}, auth: any = AUTH) {
    E.VECTORIZE.query = vi.fn(async () => ({ matches: score === null ? [] : [{ id: idVec, score }] }));
    const { server, registered } = makeServer();
    registerRecall(server, E, auth);
    const r = await registered.recall({ query, ...extra });
    expect(r.isError).toBeUndefined();
    return payload(r);
  }

  it('score fraco e palavra que nenhuma nota tem: weak_match primeiro, results preservados', async () => {
    const p = await run('xyzzykeyword palavraqueniguemtem', 0.45);
    expect(p.weak_match).toBe(true);
    expect(p.warning).toContain('0.45');
    expect(p.results.length).toBeGreaterThan(0);
    expect(Object.keys(p)[0]).toBe('weak_match');
  });

  it('score forte: sem aviso', async () => {
    const p = await run('xyzzykeyword palavraqueniguemtem', 0.83);
    expect(p).not.toHaveProperty('weak_match');
    expect(p).not.toHaveProperty('warning');
  });

  it('score fraco mas todas as palavras existem numa nota: sem aviso', async () => {
    const p = await run('xyzzykeyword texto', 0.45);
    expect(p).not.toHaveProperty('weak_match');
  });

  it('com domains_filter: sem aviso', async () => {
    const p = await run('xyzzykeyword palavraqueniguemtem', 0.45, { domains_filter: ['sales'] });
    expect(p).not.toHaveProperty('weak_match');
  });

  it('sem nenhum match vetorial: weak_match com n/a', async () => {
    const p = await run('xyzzykeyword palavraqueniguemtem', null);
    expect(p.weak_match).toBe(true);
    expect(p.warning).toContain('n/a');
  });

  it('nota privada com todas as palavras não conta pra quem não vê privadas', async () => {
    await E.DB.prepare(
      `INSERT INTO notes (id,title,body,tldr,domains,kind,private,created_at,updated_at,deleted_at)
       VALUES (?,?,?,?,?,?,?,?,?,NULL)`
    ).bind('priv1', 'Segredo', 'xyzzykeyword zorblat corpo', 'xyzzykeyword zorblat', '["leadership"]', 'decision', 1, 1000, 1000).run();
    const p = await run('xyzzykeyword zorblat', 0.45, {}, PAT_NO_PRIVATE);
    expect(p.weak_match).toBe(true);
  });
});
