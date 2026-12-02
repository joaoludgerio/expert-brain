import { env } from 'cloudflare:test';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { registerRecall, diversifyByDomain, DIVERSITY_BLOCK, DIVERSITY_CAP } from '../../src/mcp/tools/recall.js';

// Spec 78 (adaptada no fork): cobertura top-60 e equilíbrio leve por domínio.
// O balanceador antigo (3 por domínio, 5 domínios) devolvia 9 resultados num
// vault dominado por dois domínios, mesmo com limit=30.

const E = env as any;
const hit = (id: string, domain: string) => ({ id, domain });

describe('diversifyByDomain', () => {
  it('pool de um dominio so: devolve tudo, na ordem original', () => {
    const pool = Array.from({ length: 20 }, (_, i) => hit(`s${i}`, 'sales'));
    expect(diversifyByDomain(pool, 20).map((h) => h.id)).toEqual(pool.map((h) => h.id));
  });

  it('dominio dominante ocupa no maximo o teto por bloco; o excedente vai pro bloco seguinte', () => {
    const pool = [
      ...Array.from({ length: 12 }, (_, i) => hit(`s${i}`, 'sales')),
      ...Array.from({ length: 10 }, (_, i) => hit(`m${i}`, 'marketing')),
    ];
    const out = diversifyByDomain(pool, pool.length);
    const first = out.slice(0, DIVERSITY_BLOCK);
    expect(first.filter((h) => h.domain === 'sales')).toHaveLength(DIVERSITY_CAP);
    expect(first.filter((h) => h.domain === 'marketing')).toHaveLength(DIVERSITY_BLOCK - DIVERSITY_CAP);
    // nada some: os 22 saem, sem repeticao, e os adiados abrem o segundo bloco
    expect(new Set(out.map((h) => h.id)).size).toBe(22);
    expect(out[DIVERSITY_BLOCK].id).toBe('s8');
  });

  it('dentro do teto, a ordem de relevancia e preservada', () => {
    const pool = [hit('a', 'sales'), hit('b', 'marketing'), hit('c', 'sales'), hit('d', 'operations')];
    expect(diversifyByDomain(pool, 4).map((h) => h.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('a ordenacao nao depende de quanto foi pedido (paginas disjuntas)', () => {
    const pool = [
      ...Array.from({ length: 25 }, (_, i) => hit(`s${i}`, 'sales')),
      ...Array.from({ length: 25 }, (_, i) => hit(`m${i}`, 'marketing')),
    ];
    const full = diversifyByDomain(pool, 50).map((h) => h.id);
    expect(diversifyByDomain(pool, 15).map((h) => h.id)).toEqual(full.slice(0, 15));
    expect(diversifyByDomain(pool, 30).map((h) => h.id)).toEqual(full.slice(0, 30));
  });
});

describe('recall — cobertura e limit respeitado (spec 78)', () => {
  let queried: number[] = [];

  beforeEach(async () => {
    await runMigrations(E);
    await E.DB.exec('DELETE FROM edges');
    await E.DB.exec('DELETE FROM tags');
    await E.DB.exec('DELETE FROM notes');
    // 40 notas em so dois dominios: 25 de sales, depois 15 de marketing.
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const id = `n${String(i).padStart(2, '0')}`;
      ids.push(id);
      const domain = i < 25 ? 'sales' : 'marketing';
      await E.DB.prepare(
        `INSERT INTO notes (id,title,body,tldr,domains,kind,created_at,updated_at) VALUES (?,?,?,?,?,'fact',?,?)`
      ).bind(id, `Nota ${id}`, 'corpo', 'tldr da nota aqui', JSON.stringify([domain]), 1000, 1000).run();
    }
    queried = [];
    E.AI = { run: vi.fn(async () => ({ data: [Array(1024).fill(0.1)] })) };
    E.VECTORIZE = {
      upsert: vi.fn(),
      query: vi.fn(async (_v: number[], opts: { topK: number }) => {
        queried.push(opts.topK);
        return { matches: ids.map((id, i) => ({ id, score: 0.9 - i * 0.01 })) };
      }),
    };
  });

  async function recall(input: Record<string, unknown>): Promise<any[]> {
    const registered: any = {};
    const server: any = { registerTool: (n: string, _m: any, h: any) => { registered[n] = h; } };
    registerRecall(server, E);
    const r = await registered.recall({ query: 'zzzqqq', ...input });
    return JSON.parse(r.content[0].text).results;
  }

  it('pede o top-60 ao indice vetorial', async () => {
    await recall({ limit: 15 });
    expect(queried).toEqual([60]);
  });

  it('limit=30 devolve 30 mesmo com o pool concentrado em dois dominios', async () => {
    const out = await recall({ limit: 30 });
    expect(out).toHaveLength(30);
  });

  it('default: 15 resultados, o dominio dominante nao passa do teto e a nota mais forte abre a lista', async () => {
    const out = await recall({ limit: 15 });
    expect(out).toHaveLength(15);
    expect(out[0].id).toBe('n00');
    expect(out.filter((x) => x.domain === 'sales')).toHaveLength(DIVERSITY_CAP);
  });

  it('offset pagina a mesma ordenacao: paginas disjuntas e o pool inteiro alcancavel', async () => {
    const p1 = await recall({ limit: 15, offset: 0 });
    const p2 = await recall({ limit: 15, offset: 15 });
    const p3 = await recall({ limit: 15, offset: 30 });
    const all = [...p1, ...p2, ...p3].map((x) => x.id);
    expect(new Set(all).size).toBe(40);
  });
});
