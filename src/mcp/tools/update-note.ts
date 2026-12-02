import { z } from 'zod';
import type { Env, AuthContext } from '../../env.js';
import { safeToolHandler, toolError, toolSuccess, writeActor, noteUrl, canSeePrivate } from '../helpers.js';
import { KNOWLEDGE_KINDS, NOTE_VALIDITIES, type NoteKind, type NoteValidity, getNoteById, getNotesByIds, updateNote, replaceTags } from '../../db/queries.js';
import { validateDomains, coalesceTldr } from '../../db/validation.js';
import { diffNoteFields, reembedNoteIfNeeded } from '../../db/note-write.js';
import { DEDUP_MIN_SCORE } from '../../web/similarity.js';
import { applyMentions } from '../mentions.js';
import { parseAsOf, asOfError } from '../validity.js';

const inputSchema = {
  id: z.string().min(1),
  title: z.string().min(1).max(200).optional(),
  body: z.string().min(1).optional(),
  tldr: z.string().min(10).optional().describe(
    'One sentence. Feynman test. Target <= 280 chars — anything longer is ACCEPTED but auto-truncated to 280 (277 + "...") with a warning in the response.'
  ),
  domains: z.array(z.string().min(1)).min(1).max(3).optional().describe('Canonical English slugs (1-3). Must be one of the 12 canonical domains unless allow_new_domain is set.'),
  kind: z.enum(KNOWLEDGE_KINDS).optional().describe(
    'concept | decision | insight | fact | pattern | principle | question'
  ),
  tags: z.array(z.string()).optional(),
  allow_new_domain: z.boolean().optional().describe(
    'Escape hatch — set true to allow domains outside the 12 canonical ones. Default false. Only use when the user explicitly opens a new area.'
  ),
  private: z.boolean().optional().describe(
    'Set true to MARK the note private (invisible via recall/get_note/expand/stats to any credential without the `private` scope). Passing false is REJECTED — un-marking a note as public is only possible in the logged-in owner UI. This is one-way from tools.'
  ),
  mentions: z.array(z.string().min(1)).optional().describe(
    'CONTACT entity ids to ADD as mentions (people/companies from the Contacts vault). Get the id FIRST via get_contact_by_phone / search_contacts — never a free-text name. Additive: this does NOT remove mentions absent from the array (use mentions_remove for that). A newly-added mention fires a `mentioned_in_brain` event on that contact\'s timeline.'
  ),
  as_of: z.string().min(1).optional().describe(
    'Date the content refers to, "YYYY-MM-DD" (BRT).'
  ),
  validity: z.enum(NOTE_VALIDITIES).optional().describe(
    "'proposed' (not agreed yet) | 'confirmed' (agreed/verified) | 'superseded' (stopped being true). Setting proposed/confirmed clears a previous superseded_by."
  ),
  superseded_by: z.string().min(1).optional().describe(
    'Id of the note that REPLACES this one. Sets validity=superseded automatically; recall then ranks this note last and points to the replacement.'
  ),
  mentions_remove: z.array(z.string().min(1)).optional().describe(
    'CONTACT entity ids to REMOVE from this note\'s mentions. Removing a mention does NOT delete the timeline event already fired on the contact (the timeline is history).'
  ),
};

const DESCRIPTION = `Edits fields of an existing note. At least one field besides id must be provided.

Editable fields: title, body, tldr, domains, kind, tags, as_of, validity, superseded_by.

VALIDITY (facts age): when a proposal closes, set validity 'confirmed'; when a fact stopped being true, set superseded_by with the id of the note that replaces it (or validity 'superseded' when nothing replaces it). Prefer this over leaving an outdated note that reads as current. No reembed.
NOT editable here: id, created_at, edges. To change edges, use link (add) or delete_link (remove); to edit a why, delete_link then link again.

FLOW: call recall() or get_note() first to confirm the id. Do not call update_note with an invented id.

REEMBEDDING: the vector index is updated automatically when tldr, domains, or kind changes (the embedding is computed from tldr and the metadata carries domains+kind). If only title/body/tags changes, no Workers AI call happens — cheap edit.

POSSIBLE_DUPLICATES IN THE RESPONSE (spec 76 — additive, only present when non-empty): if the edit re-embedded the note (tldr/domains/kind changed) and the new vector landed close (score >= 0.80) to another existing note, the response carries a possible_duplicates array — same shape as save_note's. This means your edit made the note read as a near-clone of something already in the vault; show it to the user and consider merging or clarifying the distinction. An edit that does NOT change tldr/domains/kind never queries the Vectorize index and never returns this field.

VALIDATION: domains must be one of the 12 canonical domains (management, sales, marketing, education, ai-applied, leadership, product, operations, personal-development, entrepreneurship, music, cognitive-science). To intentionally introduce a non-canonical domain, pass allow_new_domain: true. tldr stays under the Feynman test — one concrete sentence, 10-280 chars (over 280 is ACCEPTED but auto-truncated to 280 with a warning in the response).

KIND VALUES: the kind field is optional here (omit to keep existing), but if provided must be one of the 7 canonical values — pick the one that best fits the note's epistemic status:
- 'concept'   — an abstract idea, model, or framework (most common default)
- 'decision'  — a choice made with preserved reasoning (design decision, strategic bet)
- 'insight'   — a personal observation or discovery ("I just realized...")
- 'fact'      — an objective data point or citable reference
- 'pattern'   — a recurring structure observed across instances
- 'principle' — a personal rule or axiom the user lives by
- 'question'  — an open question worth revisiting (not yet answered)

DOMAIN ORDER IS SIGNIFICANT: reordering domains counts as a change and triggers a reembed. recall treats the FIRST domain as the note's primary bucket for balancing, so reordering changes retrieval behavior.

TAGS: passing an empty array (\`tags: []\`) clears all tags on the note. Omitting the tags field leaves existing tags untouched.

INDEXING LATENCY: if tldr/domains/kind changed, recall may take ~1-2 minutes to reflect the new content. get_note returns the fresh values immediately.`;

// Mesmo shape do possible_duplicates do save_note (spec 71) — reason é sempre
// 'vector' aqui: update_note não tem candidato por título (o gate de FTS é
// coisa do write de nota NOVA).
interface DuplicateCandidate {
  id: string; title: string; tldr: string;
  score: number; reason: 'vector';
}

interface UpdateNoteInput {
  id: string;
  title?: string;
  body?: string;
  tldr?: string;
  domains?: string[];
  kind?: NoteKind;
  tags?: string[];
  allow_new_domain?: boolean;
  private?: boolean;
  mentions?: string[];
  mentions_remove?: string[];
  as_of?: string;
  validity?: NoteValidity;
  superseded_by?: string;
}

export function registerUpdateNote(server: any, env: Env, auth: AuthContext): void {
  const actor = writeActor(auth);
  server.registerTool(
    'update_note',
    {
      description: DESCRIPTION,
      inputSchema,
      annotations: {
        title: 'Update existing note',
        resource: 'notes',
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safeToolHandler(async (input: UpdateNoteInput) => {
      const { id, title, body, domains, kind, tags } = input;
      // Coalescing em vez de rejeição (auditoria 07/2026): tldr acima de 280
      // chars era rejeitado pelo schema e a edição se perdia. Agora trunca em
      // 277+"..." e devolve warning.
      let tldr = input.tldr;
      let tldrWarning: string | null = null;
      if (tldr !== undefined) {
        const coalesced = coalesceTldr(tldr);
        tldr = coalesced.tldr;
        tldrWarning = coalesced.warning;
      }
      // Selo de privacidade (spec 31): desmarcar (private: false) é PROIBIDO via tool —
      // só a UI logada do dono (POST /app/notes/{id}/private) torna pública, pra um
      // agente comprometido/enganado não des-privatizar em massa. Marcar (true) é ok.
      if (input.private === false) {
        return toolError(
          `Cannot set a note back to public via update_note. Un-marking is only possible in the ` +
          `logged-in owner UI at /app/notes/${id}. update_note can only MARK a note private (private: true).`
        );
      }
      const setsPrivate = input.private === true;
      const touchesMentions = (input.mentions?.length ?? 0) > 0 || (input.mentions_remove?.length ?? 0) > 0;
      const touchesValidity = input.as_of !== undefined || input.validity !== undefined
        || input.superseded_by !== undefined;
      const touchesD1Columns = title !== undefined || body !== undefined || tldr !== undefined
        || domains !== undefined || kind !== undefined || setsPrivate || touchesValidity;
      if (!touchesD1Columns && tags === undefined && !touchesMentions) {
        return toolError(
          `update_note requires at least one field besides id to be provided. ` +
          `Editable fields: title, body, tldr, domains, kind, tags, private (true only), mentions, mentions_remove, as_of, validity, superseded_by.`
        );
      }

      // canSeePrivate: um caller sem escopo `private` não enxerga nota já privada
      // (recebe "not found", como get_note) — mas ainda pode MARCAR uma nota pública.
      const existing = await getNoteById(env, id, false, canSeePrivate(auth));
      if (!existing) {
        return toolError(
          `Note '${id}' not found in the vault. Call recall() or get_note() to confirm the id. Do NOT retry with this id.`
        );
      }

      // Tasks (kind='task') NÃO se editam por aqui: update_note re-embeda em
      // mudança de tldr/domains, e task de propósito não tem vetor. Use as tools
      // de task (complete_task pra concluir; o Kanban /app/tasks pro resto).
      if (existing.kind === 'task') {
        return toolError(
          `Note '${id}' is a task (kind='task'), not a knowledge note. Edit tasks via complete_task ` +
          `(to finish) or the /app/tasks board — update_note is for knowledge notes only.`
        );
      }

      // Validade de fato (migration 0031): valida ANTES de qualquer escrita.
      let asOf: number | undefined;
      if (input.as_of !== undefined) {
        const parsed = parseAsOf(input.as_of);
        if (parsed === null) return toolError(asOfError(input.as_of));
        asOf = parsed;
      }
      if (input.superseded_by !== undefined) {
        if (input.superseded_by === id) {
          return toolError(`A note cannot be superseded by itself. Pass the id of the note that replaces '${id}'.`);
        }
        if (input.validity !== undefined && input.validity !== 'superseded') {
          return toolError(`superseded_by implies validity 'superseded' — do not pass validity '${input.validity}' together with it.`);
        }
        const replacement = await getNoteById(env, input.superseded_by, false, canSeePrivate(auth));
        if (!replacement || replacement.kind === 'task') {
          return toolError(
            `Note '${input.superseded_by}' (superseded_by) not found in the vault, or it is a task. Call recall() to find the replacing note.`
          );
        }
      }
      // superseded_by marca superada; proposed/confirmed desfaz uma substituição antiga.
      const validity: NoteValidity | undefined = input.superseded_by !== undefined ? 'superseded' : input.validity;
      const supersededBy: string | null | undefined = input.superseded_by !== undefined
        ? input.superseded_by
        : (input.validity === 'proposed' || input.validity === 'confirmed') ? null : undefined;

      if (domains !== undefined) {
        const err = validateDomains(domains, {
          allowNewDomain: input.allow_new_domain ?? false,
        });
        if (err) return toolError(err);
      }

      // Diff + decisão de reembed vêm da MESMA função que o endpoint web usa
      // (src/db/note-write.ts) — zero duplicação da regra tldr/domains/kind.
      const { fieldsChanged: colFieldsChanged } = diffNoteFields(existing, {
        title, body, tldr, domains, kind,
      });

      const now = Date.now();
      const fieldsChanged: string[] = [...colFieldsChanged];
      if (setsPrivate) fieldsChanged.push('private');
      if (asOf !== undefined) fieldsChanged.push('as_of');
      if (validity !== undefined) fieldsChanged.push('validity');
      if (input.superseded_by !== undefined) fieldsChanged.push('superseded_by');

      if (touchesD1Columns) {
        await updateNote(env, id, {
          title, body, tldr,
          domains: domains !== undefined ? JSON.stringify(domains) : undefined,
          kind,
          // Marcar privada (spec 31): 1 só. `private: false` já foi barrado acima.
          private: setsPrivate ? 1 : undefined,
          as_of: asOf,
          validity,
          superseded_by: supersededBy,
          updated_at: now,
        }, undefined, actor);
      }

      if (tags !== undefined) {
        await replaceTags(env, id, tags);
        // Ensure updated_at advances even when only tags changed — downstream
        // code treats notes.updated_at as the "this note was edited" signal.
        if (!touchesD1Columns) {
          await updateNote(env, id, { updated_at: now }, undefined, actor);
        }
        fieldsChanged.push('tags');
      }

      // Re-embeda pela função compartilhada (só se tldr/domains/kind mudou). Os
      // matches vêm da MESMA consulta que já persistiu as similar edges — zero
      // segunda chamada ao Vectorize (spec 76).
      const { reembedded, matches } = await reembedNoteIfNeeded(env, existing, {
        title, body, tldr, domains, kind,
      });

      // possible_duplicates (spec 76): só quando o re-embed achou vizinho >= o
      // gate de duplicata. Filtra a própria nota (o Vectorize já reindexou o
      // vetor NOVO dela antes desta consulta, então ela pode aparecer como seu
      // próprio match) e hidrata com o selo de privacidade do CALLER — mesmo
      // padrão do save_note (candidato privado some pra credencial sem escopo).
      let possibleDuplicates: DuplicateCandidate[] = [];
      if (matches.length > 0) {
        const candidates = matches.filter((m) => m.id !== id && m.score >= DEDUP_MIN_SCORE);
        if (candidates.length > 0) {
          const hydrated = await getNotesByIds(env, candidates.map((m) => m.id), canSeePrivate(auth));
          const byId = new Map(hydrated.map((r) => [r.id, r]));
          for (const m of candidates) {
            const row = byId.get(m.id);
            if (!row) continue;
            possibleDuplicates.push({ id: m.id, title: row.title, tldr: row.tldr, score: m.score, reason: 'vector' });
          }
        }
      }

      // Menções (spec 62): add/remove. Tolerante a falha do contacts (applyMentions engole
      // tudo — a menção D1 grava, o evento na timeline é eco). O título usado no contexto do
      // evento é o NOVO (se mudou) ou o existente.
      let mentionsChanged: { created: number; removed: number } | undefined;
      if (touchesMentions) {
        mentionsChanged = await applyMentions(env, {
          noteId: id,
          title: title ?? existing.title,
          url: noteUrl(env, id),
          add: input.mentions,
          remove: input.mentions_remove,
          seePrivate: canSeePrivate(auth),
          // Estado FINAL da nota: já era privada OU está sendo marcada nesta escrita.
          notePrivate: setsPrivate || existing.private === 1,
        });
        if (mentionsChanged.created > 0 || mentionsChanged.removed > 0) fieldsChanged.push('mentions');
      }

      return toolSuccess({
        id,
        updated: true,
        fields_changed: fieldsChanged,
        reembedded,
        ...(mentionsChanged ? { mentions_created: mentionsChanged.created, mentions_removed: mentionsChanged.removed } : {}),
        ...(possibleDuplicates.length > 0 ? { possible_duplicates: possibleDuplicates } : {}),
        // Coalescing de tldr (auditoria 07/2026): presente SÓ quando truncou.
        ...(tldrWarning ? { tldr_truncated: true, warning: tldrWarning } : {}),
      });
    }) as any
  );
}
