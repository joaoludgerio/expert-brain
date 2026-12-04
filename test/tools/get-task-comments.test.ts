import { env } from 'cloudflare:test';
import { beforeEach, describe, it, expect } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { insertTask, addTaskComment } from '../../src/db/queries.js';
import { registerGetTask } from '../../src/mcp/tools/get-task.js';

const E = env as any;
const OWNER = { email: 'o@x', loggedInAt: 0 } as any;

function getTask() {
  const r: any = {};
  registerGetTask({ registerTool: (n: string, _m: any, h: any) => { r[n] = h; } } as any, E, OWNER);
  return r.get_task;
}

async function seedTask(id: string, comments: number) {
  const now = Date.now();
  await insertTask(E, {
    id, title: id, body: 'corpo', tldr: id, domains: '["operations"]',
    status: 'open', due_at: null, priority: null, created_at: now, updated_at: now,
  });
  for (let i = 1; i <= comments; i++) {
    await addTaskComment(E, { id: `${id}-c${i}`, task_id: id, author: 'agent', author_name: null, body: `c${i}`, created_at: 1000 + i });
  }
}

describe('get_task comments_limit', () => {
  beforeEach(async () => {
    await runMigrations(E);
    await E.DB.exec('DELETE FROM task_comments');
    await E.DB.exec('DELETE FROM notes');
  });

  it('sem parâmetro devolve os 5 mais recentes em ordem cronológica', async () => {
    await seedTask('t1', 7);
    const p = JSON.parse((await getTask()({ id: 't1' })).content[0].text);
    expect(p.comments.map((c: any) => c.body)).toEqual(['c3', 'c4', 'c5', 'c6', 'c7']);
    expect(p.comment_count).toBe(7);
    expect(p.comments_omitted).toBe(2);
  });

  it('comments_limit 0 pula a thread', async () => {
    await seedTask('t1', 7);
    const p = JSON.parse((await getTask()({ id: 't1', comments_limit: 0 })).content[0].text);
    expect(p.comments).toEqual([]);
    expect(p.comments_omitted).toBe(7);
  });

  it('comments_limit 50 devolve todos', async () => {
    await seedTask('t1', 7);
    const p = JSON.parse((await getTask()({ id: 't1', comments_limit: 50 })).content[0].text);
    expect(p.comments).toHaveLength(7);
    expect(p.comments_omitted).toBe(0);
  });

  it('thread curta sai inteira', async () => {
    await seedTask('t1', 2);
    const p = JSON.parse((await getTask()({ id: 't1' })).content[0].text);
    expect(p.comments.map((c: any) => c.body)).toEqual(['c1', 'c2']);
    expect(p.comments_omitted).toBe(0);
  });
});
