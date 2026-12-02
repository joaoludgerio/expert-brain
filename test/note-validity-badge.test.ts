import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, it, expect } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { signSession } from '../src/web/session.js';

// Selo de validade no detalhe da nota (/app/notes/<id>): o dono vê no navegador
// o mesmo estado que o agente recebe no recall (proposta/confirmada/substituída).

const E = env as any;
const AS_OF = Date.UTC(2026, 10, 29, 15, 0); // 29/11/2026 em BRT

async function cookie(): Promise<string> {
  const token = await signSession(E.OWNER_EMAIL, E.SESSION_SECRET, Math.floor(Date.now() / 1000));
  return `eb_session=${token}`;
}

async function seed(id: string, v: { validity?: string | null; as_of?: number | null; superseded_by?: string | null }) {
  await E.DB.prepare(
    `INSERT INTO notes (id,title,body,tldr,domains,kind,created_at,updated_at,as_of,validity,superseded_by)
     VALUES (?,?,?,?,?,'fact',?,?,?,?,?)`
  ).bind(id, `Nota ${id}`, 'corpo', 'tldr da nota aqui', '["operations"]', 1000, 1000,
    v.as_of ?? null, v.validity ?? null, v.superseded_by ?? null).run();
}

async function page(id: string): Promise<string> {
  const res = await SELF.fetch(`https://x/app/notes/${id}`, { headers: { cookie: await cookie() } });
  expect(res.status).toBe(200);
  return res.text();
}

describe('selo de validade no detalhe da nota', () => {
  beforeEach(async () => {
    await runMigrations(E);
    await E.DB.exec('DELETE FROM notes');
  });

  it('nota sem validade e sem as_of: sem selo', async () => {
    await seed('n0', {});
    expect(await page('n0')).not.toContain('class="validity-badge');
  });

  it('proposta com as_of: selo com estado e data', async () => {
    await seed('n1', { validity: 'proposed', as_of: AS_OF });
    const html = await page('n1');
    expect(html).toContain('class="validity-badge validity-proposed"');
    expect(html).toContain('proposta · 29/11/2026');
  });

  it('confirmada sem as_of: so o estado', async () => {
    await seed('n2', { validity: 'confirmed' });
    expect(await page('n2')).toContain('class="validity-badge validity-confirmed">confirmada</span>');
  });

  it('substituida: selo e link pra nota nova', async () => {
    await seed('nova', {});
    await seed('n3', { validity: 'superseded', superseded_by: 'nova' });
    const html = await page('n3');
    expect(html).toContain('class="validity-badge validity-superseded" href="/app/notes/nova"');
  });

  it('so as_of, sem validade: mostra a data de referencia', async () => {
    await seed('n4', { as_of: AS_OF });
    expect(await page('n4')).toContain('vale em 29/11/2026');
  });
});
