import { z } from 'zod';
import type { Env, AuthContext } from '../../env.js';
import { safeToolHandler, toolError, toolSuccess, noteUrl, canSeePrivate } from '../helpers.js';
import { ftsSearch, ftsHasAllTerms, getNotesByIds, NON_TASK_FILTER, PUBLIC_ONLY_FILTER, type NoteRow } from '../../db/queries.js';
import { validityForOutput } from '../validity.js';
import { validateDomains } from '../../db/validation.js';
import { embed, queryVector } from '../../vector/index.js';

const inputSchema = {
  query: z.string().min(1),
  limit: z.number().int().min(1).max(30).optional().default(15),
  offset: z.number().int().min(0).optional().default(0),
  domains_filter: z.array(z.string()).optional(),
};

const DESCRIPTION = `Hybrid cross-domain search in the vault (vector + FTS).

Returns up to \`limit\` results ordered by relevance, with a light domain balance: in every block of 15 results no single domain takes more than 8, so a dominant domain cannot crowd everything else out and a weak note never displaces a strong one just to add variety.
Returns only {id, title, domain, kind, tldr} — NEVER the body. To read the body, call get_note(id).

Query in any language — the embedding model is multilingual and matches across languages. A Portuguese query can surface English notes and vice versa.

QUERY STYLE: prefer the literal vocabulary of the note's domain over metaphorical paraphrases. Embeddings activate on semantic proximity to domain terms, not on figurative reinterpretation — "compound interest software" will find a note that an abstract metaphor like "compounding running to stand still" misses. If a first query returns empty, reformulate with domain-literal terms before concluding the note doesn't exist.

IMPORTANT: read ALL returned domains before answering. The valuable match often comes from the unexpected domain — that is exactly what the vault is for. If domains_filter is provided, all entries must be canonical English slugs (same rules as save_note.domains).

DOMAINS_FILTER SEMANTICS: the filter does TWO things — (a) restricts results to notes that contain at least one of the listed domains (matches on any domain in the note, not just the primary) AND (b) pulls every note in those domains into the pool even if they didn't match the query semantically. So recall("anything", domains_filter=["X"]) returns "notes in domain X, ordered by relevance to the query, with semantic matches ranked above domain-only matches". Use this when the user asks "show me everything I have on X".

WHEN domains_filter IS SET, the cross-domain balancing is TURNED OFF (you already scoped the search explicitly): results come strictly ordered by relevance (semantic matches > keyword matches > domain-only matches by recency) and \`limit\` is respected in full — no per-domain cap. To enumerate a whole domain, paginate with \`offset\`: call limit=30, offset=0, then offset=30, then offset=60, until a page returns fewer than \`limit\` results. Up to 200 notes per domain are reachable this way. WITHOUT a filter, the light balance above applies, \`limit\` is respected in full (up to 30) and \`offset\` pages through the same ordering (offset=15 continues where the first 15 stopped; the semantic pool is the top 60 vector matches plus keyword matches).

SCORE (spec 71/74): each result carries \`score\` — the RAW cosine similarity from the vector index (bge-m3), NOT a calibrated probability. Reference bands: >= 0.80 near-duplicate territory (if you are about to save_note something like it, STOP and read that note first), 0.60-0.79 related (link candidate), < 0.60 weak. \`score: null\` means the note entered the results via keyword (FTS) or domain retrieval only — no vector metric available; null is honest, do not invent one.

WEAK MATCH: when no result reaches 0.60 similarity AND no note contains every word of the query, the response carries \`weak_match: true\` and a \`warning\` before \`results\`. The results are then only loosely related: do not treat them as the answer. For a person or company go to search_contacts; for ongoing work go to list_tasks with query. Never emitted when domains_filter is set.

VALIDITY (facts age): every result carries \`as_of\` — the date the content refers to (YYYY-MM-DD; the save date when none was declared). Read it before treating a fact as current. \`validity\` appears only when declared: 'proposed' = offered/planned, NOT agreed; 'confirmed' = agreed/verified; 'superseded' = no longer true (ranked last; \`superseded_by\` points to the replacement — read THAT note instead).

INDEXING LATENCY: Cloudflare Vectorize is eventually consistent — a note saved via save_note can take up to ~1-2 minutes to become queryable via recall. If a user asks you to find a concept they JUST saved and the recall returns empty, that is probably indexing delay, NOT a missing note. Do NOT tell the user the vault is broken. Either (a) wait and retry, (b) use get_note on the id returned by save_note if you still have it, or (c) explain the delay and ask the user to try again in a minute. FTS5 search is strongly consistent and returns results immediately, so a recall that matches by keyword often still surfaces fresh notes even when the vector side is still indexing.`;

interface RecallHit {
  id: string; title: string; domain: string; kind: string | null; tldr: string;
  // Full list of domains on the note, used for filter matching. The `domain`
  // field above is still the primary (domains[0]) — kept for the balancing
  // logic and the external response shape. `allDomains` is only for filtering.
  allDomains: string[];
  // Validade de fato (migration 0031) — viram as_of/validity/superseded_by no output.
  created_at: number; as_of?: number | null; validity?: string | null; superseded_by?: string | null;
}

// Cobertura da porta semântica (spec 78): top-60 do Vectorize. Com 30, nota
// relevante fora da janela e sem match de keyword era inalcançável.
const VECTOR_TOP_K = 60;

// Abaixo disso o cosseno é "fraco" (mesma faixa da description); base do aviso weak_match.
export const WEAK_MATCH_THRESHOLD = 0.6;

// Equilíbrio leve por domínio (spec 78, adaptado): o pool já vem em ordem de
// relevância; a cada bloco de DIVERSITY_BLOCK resultados, um domínio primário
// ocupa no máximo DIVERSITY_CAP posições. Quem estoura o teto NÃO é descartado:
// fica pro bloco seguinte (ou completa o bloco atual se não houver mais ninguém).
// O balanceador antigo (3 por domínio, 5 domínios) jogava fora os hits 4+ do
// domínio dominante e devolvia no máximo ~15, mesmo com limit=30: num vault em
// que dois domínios concentram a maior parte das notas, sobravam 9 resultados e
// nota fraca de outro domínio passava na frente de nota forte.
// A ordenação é determinística e NÃO depende de limit/offset, então as páginas
// são disjuntas. `need` só evita ordenar o pool inteiro à toa.
export const DIVERSITY_BLOCK = 15;
export const DIVERSITY_CAP = 8;

export function diversifyByDomain<T extends { domain: string }>(pool: T[], need: number): T[] {
  const out: T[] = [];
  let remaining = pool;
  while (remaining.length > 0 && out.length < need) {
    const block: T[] = [];
    const deferred: T[] = [];
    const perDomain = new Map<string, number>();
    let i = 0;
    for (; i < remaining.length && block.length < DIVERSITY_BLOCK; i++) {
      const h = remaining[i];
      const count = perDomain.get(h.domain) ?? 0;
      if (count >= DIVERSITY_CAP) { deferred.push(h); continue; }
      perDomain.set(h.domain, count + 1);
      block.push(h);
    }
    const rest = remaining.slice(i);
    // Pool acabou antes de fechar o bloco: completa com os adiados, em ordem.
    while (block.length < DIVERSITY_BLOCK && deferred.length > 0) block.push(deferred.shift()!);
    out.push(...block);
    remaining = [...deferred, ...rest];
  }
  return out;
}

interface RecallInput { query: string; limit?: number; offset?: number; domains_filter?: string[]; }

export function registerRecall(server: any, env: Env, auth?: AuthContext): void {
  // Selo de privacidade (spec 31): quem não pode ver privadas recebe o filtro em TODAS
  // as 3 fontes do pool (retrieval por domínio, FTS e hidratação D1). O Vectorize pode
  // devolver ids privados — eles caem na hidratação (getNotesByIds), nunca no resultado.
  const seePrivate = canSeePrivate(auth);
  server.registerTool(
    'recall',
    {
      description: DESCRIPTION,
      inputSchema,
      annotations: {
        title: 'Cross-domain recall',
        resource: 'notes',
        readOnlyHint: true, destructiveHint: false, openWorldHint: false,
      },
    },
    safeToolHandler(async (input: RecallInput) => {
      if (input.domains_filter && input.domains_filter.length > 0) {
        const err = validateDomains(input.domains_filter);
        if (err) return toolError(err);
      }

      const limit = input.limit ?? 15;
      const offset = input.offset ?? 0;
      const vec = await embed(env, input.query);
      const [vectorMatches, ftsRows] = await Promise.all([
        queryVector(env, vec, VECTOR_TOP_K),
        ftsSearch(env, input.query, 30, false, seePrivate),
      ]);

      const ids = new Set<string>();
      // Score por id (spec 74): cosseno cru do Vectorize. Id repetido no top-K
      // fica com o MAIOR score. Quem entra no pool só via FTS/domínio não tem
      // métrica vetorial — sai como null no shape final.
      const scoreById = new Map<string, number>();
      for (const m of vectorMatches) {
        ids.add(m.id);
        const prev = scoreById.get(m.id);
        if (prev === undefined || m.score > prev) scoreById.set(m.id, m.score);
      }
      for (const r of ftsRows) ids.add(r.id);

      // When a domain filter is set, also pull every note in those domains.
      // Without this, a query like recall("feedback loop", filter=["evolutionary-biology"])
      // returns [] whenever the evo-bio notes fall outside the top-30 semantic
      // window — the filter can only drop, never add. Union-ing the two pools
      // means domain-scoped queries always surface the domain contents.
      const domainFilterIds: string[] = [];
      if (input.domains_filter?.length) {
        const dfPlaceholders = input.domains_filter.map(() => '?').join(',');
        const domainRows = await env.DB.prepare(
          // NON_TASK_FILTER exclui kind='task' — sem ele, tasks (que têm domains)
          // vazariam pro pool via este retrieval e sobreviveriam até o resultado
          // (o filtro em memória filtra por domínio, não por kind). LIMIT 200 é o
          // teto real de enumeração de um domínio via offset; o chunking da
          // hidratação (getNotesByIds) absorve o pool maior.
          // Selo de privacidade (spec 31): sem escopo, o pool por domínio também
          // exclui privadas (senão a nota privada entraria via retrieval de domínio).
          `SELECT DISTINCT n.id
           FROM notes n, json_each(n.domains) je
           WHERE je.value IN (${dfPlaceholders}) AND n.deleted_at IS NULL
             AND ${NON_TASK_FILTER}${seePrivate ? '' : ` AND n.${PUBLIC_ONLY_FILTER}`}
           ORDER BY n.updated_at DESC
           LIMIT 200`
        ).bind(...input.domains_filter).all<{ id: string }>();
        for (const r of domainRows.results ?? []) {
          domainFilterIds.push(r.id);
          ids.add(r.id);
        }
      }

      if (ids.size === 0) return toolSuccess({ results: [] });

      // Hidratação chunkada em lotes de 100 (getNotesByIds) — o pool pode chegar a
      // 60 (vetor) + 30 (FTS) + 200 (domain retrieval) = até 290 ids únicos, bem
      // acima do cap de ~100 binds por statement do D1 (que faria a query estourar
      // em runtime com "too many SQL variables"). getNotesByIds também aplica o
      // NON_TASK_FILTER — defesa em profundidade contra qualquer id de task no pool.
      const hydrated = await getNotesByIds(env, Array.from(ids), seePrivate);

      const byId = new Map<string, RecallHit>();
      for (const r of hydrated) {
        const domains: string[] = JSON.parse(r.domains);
        byId.set(r.id, {
          id: r.id, title: r.title, tldr: r.tldr, kind: r.kind,
          domain: domains[0] ?? 'unknown',
          allDomains: domains,
          created_at: r.created_at, as_of: r.as_of, validity: r.validity, superseded_by: r.superseded_by,
        });
      }

      const vectorOrder = vectorMatches.map((m) => m.id).filter((id) => byId.has(id));
      const ftsOrder = ftsRows.map((r) => r.id).filter((id) => byId.has(id) && !vectorOrder.includes(id));
      // Domain-filter-injected ids go LAST so that actual semantic/keyword
      // matches stay prioritized in the final ordering; domain-retrieval
      // notes only surface after the relevant ones run out.
      const already = new Set<string>([...vectorOrder, ...ftsOrder]);
      const domainOnlyOrder = domainFilterIds.filter((id) => byId.has(id) && !already.has(id));
      const merged = [...vectorOrder, ...ftsOrder, ...domainOnlyOrder];

      let pool: RecallHit[] = merged.map((id) => byId.get(id)!).filter(Boolean);
      // Nota superada continua achável, mas depois de tudo que ainda vale (ordem
      // relativa preservada nos dois grupos).
      pool = [...pool.filter((h) => h.validity !== 'superseded'), ...pool.filter((h) => h.validity === 'superseded')];
      if (input.domains_filter?.length) {
        // Match on ANY domain in the note, not just the primary. A note with
        // domains: ["systems-thinking", "evolutionary-biology"] should pass the
        // filter ["evolutionary-biology"] even though it's not the primary —
        // otherwise asking "show me everything in X" misses notes that were
        // tagged with X as a secondary domain.
        const allow = new Set(input.domains_filter);
        pool = pool.filter((h) => h.allDomains.some((d) => allow.has(d)));
      }

      let picked: RecallHit[];
      if (input.domains_filter?.length) {
        // COM filtro explícito, o usuário já escopou a busca — desligamos o
        // equilíbrio por domínio e servimos o pool ordenado por relevância, respeitando
        // limit+offset integralmente. É isso que habilita enumerar um domínio
        // inteiro paginando (offset=0, offset=limit, ...).
        picked = pool.slice(offset, offset + limit);
      } else {
        // SEM filtro: relevância com equilíbrio leve por domínio (diversifyByDomain),
        // e limit/offset respeitados por inteiro em cima dessa ordenação.
        picked = diversifyByDomain(pool, offset + limit).slice(offset, offset + limit);
      }

      // Strip allDomains before returning — it's only used internally for
      // filter matching. External shape is {id, title, domain, kind, tldr, url,
      // score} (url is a clickable link to the note, like save_note returns;
      // score é o cosseno do vetor, null pra hit só de FTS/domínio — spec 74).
      const results = picked.map(({ allDomains: _drop, created_at, as_of, validity, superseded_by, ...rest }) => ({
        ...rest,
        ...validityForOutput({ created_at, as_of, validity: validity as NoteRow['validity'], superseded_by }),
        url: noteUrl(env, rest.id),
        score: scoreById.get(rest.id) ?? null,
      }));
      // Aviso de busca fraca: nenhum score vetorial do pool chega ao limiar E nenhuma nota
      // tem todas as palavras da consulta. Só sem domains_filter. A consulta extra roda
      // apenas quando o vetor já veio fraco.
      if (!input.domains_filter?.length && results.length > 0) {
        const scores = pool.map((h) => scoreById.get(h.id)).filter((s): s is number => s !== undefined);
        const best = scores.length ? Math.max(...scores) : null;
        if ((best === null || best < WEAK_MATCH_THRESHOLD) && !(await ftsHasAllTerms(env, input.query, seePrivate))) {
          return toolSuccess({
            weak_match: true,
            warning: `No strong match: best semantic score is ${best === null ? 'n/a' : best.toFixed(2)} (below ${WEAK_MATCH_THRESHOLD.toFixed(2)}) and no note contains every word of the query. Treat the results as loosely related, not as an answer: the vault probably has no note on this exact subject. For a person or company use search_contacts; for ongoing work use list_tasks with query.`,
            results,
          });
        }
      }
      return toolSuccess({ results });
    }) as any
  );
}
