import { env } from 'cloudflare:test';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { registerSaveNote } from '../../src/mcp/tools/save-note.js';
import { registerUpdateNote } from '../../src/mcp/tools/update-note.js';
import { registerGetNote } from '../../src/mcp/tools/get-note.js';
import { registerRecall } from '../../src/mcp/tools/recall.js';

// Validade de fato (migration 0031): as_of, validity e supersedes nas tools de nota.

const E = env as any;
const AUTH = { email: 'test@example.com', loggedInAt: 0 };

function makeServer() {
  const registered: Record<string, any> = {};
  const server: any = {
    registerTool: (name: string, _meta: any, handler: any) => { registered[name] = handler; },
  };
  return { server, registered };
}
function payload(r: any): any {
  return JSON.parse(r.content[0].text);
}

describe('validade de fato', () => {
  let tools: Record<string, any>;

  beforeEach(async () => {
    E.AI = { run: vi.fn(async () => ({ data: [Array(1024).fill(0.1)] })) };
    E.VECTORIZE = { upsert: vi.fn(async () => ({})), query: vi.fn(async () => ({ matches: [] })) };
    await runMigrations(E);
    await E.DB.prepare('DELETE FROM edges').run();
    await E.DB.prepare('DELETE FROM similar_edges').run();
    await E.DB.prepare('DELETE FROM tags').run();
    await E.DB.prepare('DELETE FROM notes').run();
    const { server, registered } = makeServer();
    registerSaveNote(server, E, AUTH);
    registerUpdateNote(server, E, AUTH);
    registerGetNote(server, E, AUTH);
    registerRecall(server, E, AUTH);
    tools = registered;
  });

  const base = { body: 'corpo', domains: ['sales'], kind: 'fact' };

  it('save_note grava as_of e validity; get_note devolve os dois', async () => {
    const saved = payload(await tools.save_note({
      ...base, title: 'Marca propôs entrevista', tldr: 'marca propôs entrevista exclusiva em dezembro',
      as_of: '2026-11-29', validity: 'proposed',
    }));
    const note = payload(await tools.get_note({ id: saved.id }));
    expect(note.as_of).toBe('2026-11-29');
    expect(note.validity).toBe('proposed');
    expect(note.superseded_by).toBeUndefined();
  });

  it('sem as_of declarado, a leitura cai na data de criação e não inventa validity', async () => {
    const saved = payload(await tools.save_note({
      ...base, title: 'Fato sem data', tldr: 'fato qualquer salvo sem data de referencia',
    }));
    const note = payload(await tools.get_note({ id: saved.id }));
    expect(note.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(note.validity).toBeUndefined();
  });

  it('as_of inválido rejeita e não salva', async () => {
    const r = await tools.save_note({
      ...base, title: 'Data ruim', tldr: 'nota com data de referencia invalida', as_of: 'ontem',
    });
    expect(r.isError).toBe(true);
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM notes').first();
    expect(n.n).toBe(0);
  });

  it('supersedes marca a nota antiga como superada e aponta pra nova', async () => {
    const old = payload(await tools.save_note({
      ...base, title: 'Entrevista acordada', tldr: 'entrevista exclusiva acordada com a marca',
    }));
    const fresh = payload(await tools.save_note({
      ...base, title: 'Entrevista recusada pelo editorial', tldr: 'editorial recusou a entrevista exclusiva da marca',
      supersedes: old.id,
    }));
    expect(fresh.superseded).toEqual({ id: old.id, title: 'Entrevista acordada' });
    const oldNote = payload(await tools.get_note({ id: old.id }));
    expect(oldNote.validity).toBe('superseded');
    expect(oldNote.superseded_by).toBe(fresh.id);
  });

  it('supersedes com id inexistente rejeita e não salva', async () => {
    const r = await tools.save_note({
      ...base, title: 'Substituta órfã', tldr: 'nota que tenta substituir um id que nao existe',
      supersedes: 'nao-existe',
    });
    expect(r.isError).toBe(true);
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM notes').first();
    expect(n.n).toBe(0);
  });

  it('update_note confirma uma proposta e desfaz substituição antiga', async () => {
    const a = payload(await tools.save_note({
      ...base, title: 'Proposta de call', tldr: 'parceiro propos call na primeira semana de dezembro',
      validity: 'proposed',
    }));
    const b = payload(await tools.save_note({
      ...base, title: 'Outra nota', tldr: 'nota usada como substituta no teste de validade',
    }));
    const sup = payload(await tools.update_note({ id: a.id, superseded_by: b.id }));
    expect(sup.fields_changed).toEqual(expect.arrayContaining(['validity', 'superseded_by']));
    expect(payload(await tools.get_note({ id: a.id })).validity).toBe('superseded');

    await tools.update_note({ id: a.id, validity: 'confirmed', as_of: '2026-12-07' });
    const after = payload(await tools.get_note({ id: a.id }));
    expect(after.validity).toBe('confirmed');
    expect(after.superseded_by).toBeUndefined();
    expect(after.as_of).toBe('2026-12-07');
  });

  it('update_note rejeita superseded_by apontando pra própria nota', async () => {
    const a = payload(await tools.save_note({
      ...base, title: 'Nota sozinha', tldr: 'nota usada pra testar auto substituicao',
    }));
    const r = await tools.update_note({ id: a.id, superseded_by: a.id });
    expect(r.isError).toBe(true);
  });

  it('recall devolve as_of e validity e põe a nota superada por último', async () => {
    const old = payload(await tools.save_note({
      ...base, title: 'Preço zzvalidade antigo', tldr: 'preco zzvalidade valia cem no trimestre passado',
      as_of: '2026-08-01',
    }));
    const fresh = payload(await tools.save_note({
      ...base, title: 'Preço zzvalidade novo', tldr: 'preco zzvalidade passou a valer duzentos',
      as_of: '2026-11-01', validity: 'confirmed', supersedes: old.id,
    }));
    // O vetor devolve a ANTIGA na frente; a ordenação final tem que inverter.
    E.VECTORIZE.query = vi.fn(async () => ({
      matches: [{ id: old.id, score: 0.9 }, { id: fresh.id, score: 0.7 }],
    }));
    const { results } = payload(await tools.recall({ query: 'zzvalidade' }));
    expect(results.map((r: any) => r.id)).toEqual([fresh.id, old.id]);
    expect(results[0]).toMatchObject({ as_of: '2026-11-01', validity: 'confirmed' });
    expect(results[1]).toMatchObject({ as_of: '2026-08-01', validity: 'superseded', superseded_by: fresh.id });
  });
});
