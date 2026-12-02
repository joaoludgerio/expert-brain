import type { NoteRow } from '../db/queries.js';
import { parseDueToMs, brtDateOnly } from '../util/time.js';

// Validade de fato (migration 0031): helpers compartilhados pelas tools de nota.

// "2026-11-29" (ou ISO com hora) em BRT → epoch ms; null se não parseia.
export function parseAsOf(input: string): number | null {
  return parseDueToMs(input);
}

export function asOfError(input: string): string {
  return `Could not parse as_of '${input}'. Pass the date the fact refers to as "YYYY-MM-DD" (BRT).`;
}

// Campos de validade pro output das tools de leitura. `as_of` sai SEMPRE (cai no
// created_at quando a nota não declara data); `validity`/`superseded_by` só
// quando preenchidos, pra não gastar tokens com null em toda linha do recall.
export function validityForOutput(
  n: Pick<NoteRow, 'created_at' | 'as_of' | 'validity' | 'superseded_by'>
): { as_of: string; validity?: string; superseded_by?: string } {
  return {
    as_of: brtDateOnly(n.as_of ?? n.created_at),
    ...(n.validity ? { validity: n.validity } : {}),
    ...(n.superseded_by ? { superseded_by: n.superseded_by } : {}),
  };
}
