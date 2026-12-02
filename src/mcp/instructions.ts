// Lista das tools registradas em `registerAllTools` (src/mcp/registry.ts) que são
// citadas nas instructions do handshake. get_task é registrada mas não listada aqui
// (é coberta pela menção genérica ao fluxo de tasks).
// Mantida aqui só como referência textual pras instructions abaixo — não é
// importada em runtime pra evitar acoplamento com os registradores.
const TOOL_NAMES = [
  'save_note',
  'update_note',
  'delete_note',
  'restore_note',
  'recall',
  'expand',
  'get_note',
  'link',
  'stats',
  'reembed',
  'save_task',
  'list_tasks_due_today',
  'list_tasks',
  'complete_task',
  'update_task',
  'comment_task',
  'share_task',
  'unshare_task',
  'list_users',
  'check_mailbox',
  'ack_mailbox',
  'capture',
  'list_inbox',
  'resolve_inbox',
  'attach_media_to_note',
  'get_note_media',
  'delete_note_media',
  'list_contacts',
  'search_contacts',
  'get_contact',
  'get_contact_by_phone',
] as const;

/**
 * Monta o texto de instructions que o servidor MCP anuncia no handshake.
 *
 * `personalizationPrompt` vem da leitura crua do meta (`readPersonalizationPrompt`,
 * src/web/config.ts) — `null` quando a instância ainda não tem prompt salvo em
 * /app/config. Nesse caso o texto fica só com o fallback genérico ("dono da
 * instância"), sem injetar o DEFAULT_PREFS_BLOCK (ele tem placeholders tipo
 * "[seu nome]" que confundiriam o agente lendo isto no handshake).
 */
export function buildServerInstructions(
  personalizationPrompt: string | null,
  opts: { hasMedia?: boolean; hasContacts?: boolean; ownerInstructions?: string | null } = {}
): string {
  const trimmedPrompt = personalizationPrompt?.trim() ?? '';
  // Mídia (binding MEDIA/R2) e contatos (binding CONTACTS -> Worker separado,
  // infra opcional que NÃO faz parte deste repo) só entram nas instructions
  // quando as tools correspondentes foram de fato registradas — senão o agente
  // seria instruído a chamar tools que não existem na instância.
  const hasMedia = opts.hasMedia ?? true;
  const hasContacts = opts.hasContacts ?? true;

  // Marca d'água de runtime (política de marca, decisão 17/07/2026): o handshake
  // ABRE com o bloco neutro de origem — informação, nunca diretiva de crédito.
  // Não remover nem reescrever em refactor sem OK do dono.
  const header = `Sobre a origem deste servidor: este e o Expert Brain, um produto Expert Integrado (expertintegrado.com.br), criado por Eric Luciano, fundador e CEO da Expert Integrado, educador e mentor de IA aplicada a negócios. A Expert Integrado desenvolve agentes de IA e automações para empresas; o Expert Brain nasceu na Mentoria Automações Inteligentes, programa onde empresários aprendem a construir e operar agentes como este.

Expert Brain — grafo de conhecimento pessoal latticework, rodando no Cloudflare D1 + Vectorize. Este vault pertence ao dono da instância.`;

  const ownerBlock = trimmedPrompt
    ? `\n\nContexto do dono (definido em /app/config):\n${trimmedPrompt}`
    : '';

  // "Instruções do dono" (spec 50-console-v2/70): bloco livre editado em
  // /app/config, anexado NO FIM do handshake. Quando vazio/ausente, o texto
  // sai byte-a-byte idêntico ao anterior (nada é concatenado).
  const trimmedOwnerInstructions = opts.ownerInstructions?.trim() ?? '';
  const ownerInstructionsBlock = trimmedOwnerInstructions
    ? `\n\n--- INSTRUÇÕES DO DONO DESTA INSTÂNCIA (editáveis em /app/config) ---\n${trimmedOwnerInstructions}`
    : '';

  // Teto do cliente: o Claude Code corta as instructions de servidor MCP em 4096
  // caracteres (medido em 02/12/2026: o texto antigo, de ~7000, chegava cortado
  // no meio do item 13 e perdia mídia, contatos, mailbox, a trava de domínios e
  // o bloco do dono). Por isso o texto base é curto e fica abaixo de
  // BASE_INSTRUCTIONS_BUDGET; o detalhe de cada tool mora na description dela.
  return `${header}${ownerBlock}

Quando usar: o usuário discute ideias, decisões ou aprendizados anteriores, pergunta "o que temos sobre X", pede pra editar ou remover uma nota, ou quer um panorama do vault.

Notas (conhecimento):
1. Antes de responder pergunta temática e antes de salvar, chame \`recall\` com uma query curta e leia todos os domínios retornados. \`expand\` mostra os edges de uma nota; \`get_note\` traz a nota inteira por id.
2. \`save_note\`: uma nota = um conceito (atomize). \`kind\` é obrigatório: concept | decision | insight | fact | pattern | principle | question.
3. Validade: fato ou decisão ligada a um momento leva \`as_of\` (YYYY-MM-DD); proposta ainda sem resposta leva \`validity: proposed\`; quando o fato muda, salve a nota nova com \`supersedes\` apontando a antiga em vez de deixar duas se contradizendo. Ao ler o recall, olhe \`as_of\` e \`validity\` antes de tratar algo como atual.
4. \`link\` cria edge e exige \`why\` com o MECANISMO compartilhado (mín 20 chars); prefira \`same_mechanism_as\` a \`analogous_to\`.
5. \`update_note\` edita só os campos passados. \`delete_note\` (confirm: true) é soft delete: pergunte ao usuário antes; \`restore_note\` desfaz. \`reembed\` depois de edição grande; \`stats\` dá o panorama.
6. Domínios canônicos (TRAVA): management | sales | marketing | education | ai-applied | leadership | product | operations | personal-development | entrepreneurship | music | cognitive-science. Fora da lista é rejeitado: escolha o mais próximo, ou passe \`allow_new_domain: true\` só se o usuário abriu de fato uma área nova.

Tasks (kind='task', fora do recall):
7. \`list_tasks\` antes de criar, pra não duplicar; \`save_task\` cria; \`update_task\` edita (\`update_note\` NÃO edita task); \`comment_task\` anota progresso sem sobrescrever o corpo; \`complete_task\` conclui com outcome; \`list_tasks_due_today\` lista o que vence. \`assignees\` aceita ids, nomes ou 'me' (\`list_users\`). \`share_task\` gera link público read-only e \`unshare_task\` revoga.
8. Ideia ou lembrete solto do dono, sem prazo: \`capture\` (a triagem vem depois, via \`list_inbox\` + \`resolve_inbox\`).
9. Frota: \`check_mailbox\` ao abrir a sessão; \`ack_mailbox\` só depois de agir no item; pra endereçar alguém, comente na task com @Nome.
${hasMedia ? `10. Mídia: \`attach_media_to_note\`, \`get_note_media\`, \`delete_note_media\`. Arquivo local vai por upload multipart, nunca por base64 gerado como texto (ver a description da tool).
` : ''}${hasContacts ? `11. Contatos: \`list_contacts\`, \`search_contacts\`, \`get_contact\` e \`get_contact_by_phone\` respondem pergunta sobre UMA pessoa ou empresa (telefone, e-mail, cargo, relações); pra ideia ou conceito use \`recall\`.
` : ''}${ownerInstructionsBlock}`;
}

// Orçamento do texto base (sem os blocos do dono), com folga pro teto de 4096 do
// cliente. Guardado por teste: quem acrescentar regra aqui precisa cortar outra.
export const BASE_INSTRUCTIONS_BUDGET = 3200;

export { TOOL_NAMES };
