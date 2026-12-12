import {
  addDaysYMD,
  buildAndValidateSession,
  buildUpcomingCalendarCheatSheet,
  computeAvailableSlotsForDate,
  findNearestAvailableSlots,
  formatCurrencyBRL,
  formatDuration,
  getDayBoundsIso,
  getEffectiveDurationMinutes,
  isExactSlotAvailable,
  isValidDateYMD,
  isValidTimeHM,
  normalizePhone,
  phoneMatchVariants,
  saoPauloLocalToMs,
  SessionSegment,
  toSaoPauloParts,
} from "./scheduling.ts";
import {
  Agendamento,
  Configuracoes,
  Env,
  MensagemHistorico,
  Repository,
  Servico,
  SlotConflictError,
  SlotDisponivel,
} from "./types.ts";

const PLACEHOLDER_CLIENT_NAMES = new Set([
  "cliente",
  "cliente whatsapp",
  "cliente teste",
  "test",
  "test user",
  "teste",
  "user",
  "usuario",
  "usuário",
  "desconhecido",
  "sem nome",
  "nao informado",
  "não informado",
  "whatsapp",
]);

export function sanitizeRealClientName(raw?: string | null): string {
  if (!raw) return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (PLACEHOLDER_CLIENT_NAMES.has(cleaned.toLowerCase())) return "";
  // Exige ao menos 2 letras reais (evita emojis isolados, pontos ou números)
  if (!/\p{L}.*\p{L}/u.test(cleaned)) return "";
  return cleaned;
}

function normalizeAsciiLower(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function wasNameMentionedByUser(candidateName: string, userMessages: string[]): boolean {
  const normCandidate = normalizeAsciiLower(candidateName);
  const tokens = normCandidate
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;

  const corpus = normalizeAsciiLower(userMessages.join(" "));
  const firstToken = tokens[0];
  const wordRegex = new RegExp(`(^|[^a-z])${firstToken}([^a-z]|$)`);
  return wordRegex.test(corpus);
}

function findExistingSameBooking(
  agendamentos: Agendamento[],
  telefone: string,
  servicoId: number,
  dateStr: string,
  timeStr: string
): Agendamento | undefined {
  if (!isValidDateYMD(dateStr) || !isValidTimeHM(timeStr)) return undefined;
  const targetStartMs = saoPauloLocalToMs(dateStr, timeStr);
  const variants = new Set(phoneMatchVariants(telefone));
  if (variants.size === 0) return undefined;

  return agendamentos.find(
    (a) =>
      a.status === "confirmado" &&
      a.servico_id === servicoId &&
      Date.parse(a.inicio) === targetStartMs &&
      variants.has(normalizePhone(a.cliente_telefone))
  );
}

function findExistingSameSession(
  agendamentos: Agendamento[],
  telefone: string,
  segments: SessionSegment[]
): Agendamento[] | undefined {
  if (segments.length === 0) return undefined;
  const variants = new Set(phoneMatchVariants(telefone));
  if (variants.size === 0) return undefined;

  const matched: Agendamento[] = [];
  for (const seg of segments) {
    const segStartMs = Date.parse(seg.inicioIso);
    const found = agendamentos.find(
      (a) =>
        a.status === "confirmado" &&
        a.servico_id === seg.servico.id &&
        Date.parse(a.inicio) === segStartMs &&
        variants.has(normalizePhone(a.cliente_telefone))
    );
    if (!found) return undefined;
    matched.push(found);
  }
  return matched;
}

function formatSessionNames(servicos: Servico[]): string {
  return servicos.map((s) => s.nome).join(" + ");
}

function formatSessionSegmentsText(segments: SessionSegment[]): string {
  return segments
    .map((seg) => `${seg.servico.nome} (${seg.horarioInicio}–${seg.horarioFim})`)
    .join(" + ");
}

async function resolveRequestedServices(
  repo: Repository,
  args: Record<string, unknown>
): Promise<
  | { ok: true; servicos: Servico[]; duracaoTotal: number; precoTotal: number }
  | { ok: false; erro: string }
> {
  const ids: number[] = [];
  if (Array.isArray(args.servico_ids) && args.servico_ids.length > 0) {
    for (const raw of args.servico_ids) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0) ids.push(n);
    }
  } else if (args.servico_id !== undefined && args.servico_id !== null) {
    const n = Number(args.servico_id);
    if (Number.isInteger(n) && n > 0) ids.push(n);
  }

  if (ids.length === 0) {
    return { ok: false, erro: "Informe ao menos um servico_id válido." };
  }

  const servicos: Servico[] = [];
  for (const id of ids) {
    const s = await repo.getServicoById(id);
    if (!s || !s.ativo) {
      return { ok: false, erro: `Serviço #${id} não encontrado ou inativo.` };
    }
    servicos.push(s);
  }

  return {
    ok: true,
    servicos,
    duracaoTotal: servicos.reduce((acc, s) => acc + s.duracao_minutos, 0),
    precoTotal: servicos.reduce((acc, s) => acc + s.preco_centavos, 0),
  };
}

function formatFriendlyHour(timeHM: string): string {
  const [hStr, mStr] = timeHM.split(":");
  const h = Number(hStr);
  if (Number.isNaN(h)) return timeHM;
  return mStr === "00" ? `${h}h` : `${h}h${mStr}`;
}

function formatAlreadyBookedMessage(
  servicoNome: string,
  inicioIso: string,
  clienteNome: string
): string {
  const p = toSaoPauloParts(inicioIso);
  return `Já está agendado! Seu ${servicoNome.toLowerCase()} está marcado para ${p.weekdayShort}, ${p.shortDateBR} às ${formatFriendlyHour(p.time)}, no nome de ${clienteNome}.`;
}

function formatNewBookingMessage(
  servicos: Servico[],
  segments: SessionSegment[],
  slot: SlotDisponivel,
  clienteNome: string,
  usarEmoji: Configuracoes["usar_emoji"]
): string {
  const emoji = usarEmoji === "sim" ? " ✨" : "";
  if (servicos.length <= 1) {
    const servico = servicos[0];
    return `Prontinho, ${clienteNome}! ${servico.nome} marcado para ${slot.dia_semana_curto}, ${slot.data_curta_br} às ${slot.horario} (${formatCurrencyBRL(servico.preco_centavos)})${emoji} Te mando um lembrete um dia antes.`;
  }
  const precoTotal = servicos.reduce((acc, s) => acc + s.preco_centavos, 0);
  const horaFim = segments[segments.length - 1]?.horarioFim ?? slot.horario_fim;
  return `Prontinho, ${clienteNome}! Sessão marcada para ${slot.dia_semana_curto}, ${slot.data_curta_br} das ${slot.horario} às ${horaFim}: ${formatSessionSegmentsText(segments)} (Total: ${formatCurrencyBRL(precoTotal)})${emoji} Te mando um lembrete um dia antes.`;
}

function pickRepresentativeFreeSlots(
  slots: SlotDisponivel[],
  maxCount = 3
): SlotDisponivel[] {
  if (slots.length <= maxCount) return slots;
  if (maxCount === 2) return [slots[0], slots[slots.length - 1]];
  const mid = Math.floor(slots.length / 2);
  return [slots[0], slots[mid], slots[slots.length - 1]];
}

/**
 * Retorna apenas as mensagens do fluxo de agendamento atual (após a última confirmação/cancelamento finalizado),
 * evitando que um horário ou "sim" de um atendimento anterior vaze para um novo pedido.
 */
function getCurrentFlowHistory(historicoAnterior: MensagemHistorico[]): MensagemHistorico[] {
  for (let i = historicoAnterior.length - 1; i >= 0; i--) {
    const m = historicoAnterior[i];
    if (
      m.role === "assistant" &&
      /(prontinho|j[aá] est[aá] agendado|marcado para|agendamento cancelado|remarcado)/i.test(
        m.text
      )
    ) {
      return historicoAnterior.slice(i + 1);
    }
  }
  return historicoAnterior.slice(-8);
}

/**
 * Verifica se a cliente realmente informou ou escolheu o horário `targetHorario` no fluxo atual.
 * Impede o modelo de inventar um horário quando a cliente disse apenas o dia ("amanhã", "terça").
 */
export function userChoseSpecificTime(
  targetHorario: string,
  activeUserTexts: string[],
  activeAssistantTexts: string[]
): boolean {
  if (!isValidTimeHM(targetHorario)) return false;
  const [hStr, mStr] = targetHorario.split(":");
  const h = Number(hStr);
  const m = Number(mStr);

  const exactColon = new RegExp(`(?<!\\d)0?${h}\\s*:\\s*${mStr}(?!\\d)`);
  const explicitHourMin =
    m === 0
      ? new RegExp(
          `(?<!\\d)0?${h}\\s*h(?:\\s*00)?(?!\\d)|\\b(?:[aà]s|as|para|pra|pro|pelas)\\s+0?${h}\\b|(?<!\\d)0?${h}\\s+horas?\\b`,
          "i"
        )
      : new RegExp(
          `(?<!\\d)0?${h}\\s*h\\s*${mStr}(?!\\d)${
            m === 30 ? `|(?<!\\d)0?${h}\\s+e\\s+meia\\b` : ""
          }`,
          "i"
        );

  for (const txt of activeUserTexts) {
    if (exactColon.test(txt) || explicitHourMin.test(txt)) {
      return true;
    }
    if (h === 12 && m === 0 && /\bmeio[\s-]?dia\b/i.test(txt)) {
      return true;
    }
  }

  // Se a assistente já havia apresentado este horário nas mensagens do fluxo atual,
  // aceita seleção curta da cliente (ex: "13", "o primeiro", "esse", "sim", "isso")
  const friendly = formatFriendlyHour(targetHorario);
  const assistantMentionedTarget = activeAssistantTexts.some(
    (txt) =>
      txt.includes(targetHorario) ||
      new RegExp(`(?<!\\d)${friendly}(?!\\d)`, "i").test(txt)
  );
  if (!assistantMentionedTarget) return false;

  const bareHour = new RegExp(`(^|\\s)0?${h}(\\s|[?!.,]|$)`);
  const selectionWord =
    /\b(sim|isso|esse|essa|primeiro|primeira|segundo|segunda|terceiro|terceira|[uú]ltimo|[uú]ltima|pode ser|pode confirmar|confirmo|confirma|fechado|combinado|ok)\b/i;

  for (const txt of activeUserTexts) {
    if ((m === 0 && bareHour.test(txt)) || selectionWord.test(txt)) {
      return true;
    }
  }

  return false;
}

/**
 * Verifica se a assistente já mostrou o resumo (data + hora) pedindo confirmação
 * e a cliente respondeu confirmando explicitamente ("sim", "isso", "pode confirmar")
 * ou informando o nome logo após o pedido de nome para confirmar aquele resumo.
 */
export function hasExplicitBookingConfirmation(
  slot: SlotDisponivel,
  activeHistory: MensagemHistorico[],
  userText: string
): boolean {
  const assistantTexts = activeHistory
    .filter((m) => m.role === "assistant")
    .map((m) => m.text);
  if (assistantTexts.length === 0) return false;

  const friendlyHour = formatFriendlyHour(slot.horario);
  const hourRegex = new RegExp(
    `(${slot.horario.replace(":", "\\:")}|(?<!\\d)${friendlyHour}(?!\\d))`,
    "i"
  );
  const confirmPromptRegex =
    /(confirm|posso marcar|posso agendar|tudo certo|seria nest|qual [eé] o seu nome|qual o seu nome|me diz seu nome|informe seu nome)/i;

  const assistantPresentedSummary = assistantTexts.some((txt) => {
    const hasDate =
      txt.includes(slot.data_curta_br) ||
      txt.includes(slot.data_br) ||
      txt.toLowerCase().includes(slot.dia_semana_curto.toLowerCase()) ||
      /\b(amanh[aã]|hoje)\b/i.test(txt);
    const hasTime = hourRegex.test(txt);
    const askedConfirm = confirmPromptRegex.test(txt);
    return hasDate && hasTime && askedConfirm;
  });

  if (!assistantPresentedSummary) return false;

  const affirmativeRegex =
    /\b(sim|isso|isso mesmo|pode confirmar|confirmo|confirma|confirmado|pode marcar|pode agendar|fechado|combinado|beleza|ok|okay|perfeito|t[aá] bom|t[aá] [oó]timo|com certeza|claro|pode sim|por favor)\b/i;
  if (affirmativeRegex.test(userText)) return true;

  // Se a última mensagem da assistente pediu o nome para confirmar o resumo já apresentado,
  // responder o nome ("Maria") conclui a confirmação sem recomeçar a conversa.
  const lastAssistant = assistantTexts[assistantTexts.length - 1];
  const askedNameToConfirm =
    /(qual [eé] o seu nome|qual o seu nome|me diz seu nome|informe seu nome)/i.test(
      lastAssistant
    );
  if (askedNameToConfirm && sanitizeRealClientName(userText) !== "") {
    return true;
  }

  return false;
}

export function stripEmojis(text: string): string {
  return text
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.;!?])/g, "$1")
    .trim();
}

/**
 * Detecta se a cliente mencionou apenas um dia da semana (ex: "quero alongamento terça 14h")
 * sem especificar data do mês ("dia 15", "15/12", "hoje", "amanhã") e sem que a assistente
 * já tenha perguntado/confirmado essa data na conversa recente.
 */
export function hasUnconfirmedAmbiguousWeekday(
  userText: string,
  historicoAnterior: MensagemHistorico[],
  targetDateYMD: string
): boolean {
  const mentionsWeekday =
    /\b(segunda(?:-feira)?|ter[cç]a(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|s[aá]bado|domingo)\b/i.test(
      userText
    );
  if (!mentionsWeekday) return false;

  const hasExplicitDateOrSpecifier =
    /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/.test(userText) ||
    /\bdia\s+\d{1,2}\b/i.test(userText) ||
    /\b(hoje|amanh[aã]|depois de amanh[aã])\b/i.test(userText) ||
    /\b(nesta|nessa|na pr[oó]xima|nessa pr[oó]xima|nesta pr[oó]xima)\b/i.test(userText);

  if (hasExplicitDateOrSpecifier) return false;

  // Verifica se a assistente já mencionou a data alvo DD/MM nas últimas mensagens (fluxo de confirmação)
  const targetParts = toSaoPauloParts(saoPauloLocalToMs(targetDateYMD, "12:00"));
  const recentAssistantTexts = historicoAnterior
    .slice(-6)
    .filter((m) => m.role === "assistant")
    .map((m) => m.text)
    .join(" ");

  if (
    recentAssistantTexts.includes(targetParts.shortDateBR) ||
    recentAssistantTexts.includes(targetParts.dateBR)
  ) {
    return false;
  }

  return true;
}

function formatSlotSummary(s: SlotDisponivel) {
  return {
    data: s.data,
    data_br: s.data_br,
    data_curta_br: s.data_curta_br,
    dia_semana: s.dia_semana,
    dia_semana_curto: s.dia_semana_curto,
    horario: s.horario,
    horario_fim: s.horario_fim,
  };
}

export function isAskingAboutOwnBookings(userText: string): boolean {
  const norm = normalizeAsciiLower(userText);
  if (/\b(cancelar|cancele|desmarcar|remarcar|remarque|mudar|trocar)\b/.test(norm)) {
    return false;
  }
  return (
    /(que data|qual data|qual dia|que dia|que horas|qual horario|quando).*(marcad|agendad|meu horario|meu agendamento)/.test(
      norm
    ) ||
    /(tenho|tem).*(agendamento|horario marcado|alguma coisa marcada|algo marcado|marcado pra mim|marcada pra mim|agendado pra mim|agendada pra mim)/.test(
      norm
    ) ||
    /(meus agendamentos|meu agendamento|meu horario marcado|o que.*tenho (marcad|agendad)|estou agendad|ja estou marcad)/.test(
      norm
    )
  );
}

function formatRealBookingsReply(agendamentos: Agendamento[], clienteNome: string): string {
  if (agendamentos.length === 0) {
    return "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?";
  }
  const saudacao = clienteNome ? `${clienteNome}, ` : "";
  if (agendamentos.length === 1) {
    const a = agendamentos[0];
    const p = toSaoPauloParts(a.inicio);
    const precoTxt =
      a.preco_centavos !== undefined ? ` (${formatCurrencyBRL(a.preco_centavos)})` : "";
    return `${saudacao}seu agendamento ativo é ${a.servico_nome || "atendimento"}${precoTxt} para ${p.weekdayName}, ${p.shortDateBR} às ${p.time}.`;
  }
  const itens = agendamentos.map((a) => {
    const p = toSaoPauloParts(a.inicio);
    return `- ${a.servico_nome || "Atendimento"}: ${p.weekdayShort}, ${p.shortDateBR} às ${p.time}`;
  });
  return `${saudacao}seus agendamentos ativos são:\n${itens.join("\n")}`;
}

function claimsBookingConfirmedOrExists(reply: string): boolean {
  const norm = normalizeAsciiLower(reply);
  // Ignora respostas que explicitamente dizem que NÃO existe agendamento ou estão apenas pedindo confirmação/nome/horário
  if (
    /(nao tem nenhum agendamento|nao encontrei nenhum agendamento|nao consegui registrar|ainda nao esta marcado|posso confirmar|confirma\?|qual e o seu nome|qual o seu nome|qual voce prefere)/.test(
      norm
    )
  ) {
    return false;
  }
  return /(prontinho|agendamento confirmado|horario confirmado|esta marcado|esta agendado|marcado para|marcada para|agendado para|agendada para|marquei para|agendei para|te mando um lembrete um dia antes|voce tem .+ (marcado|marcada|agendado|agendada))/.test(
    norm
  );
}

function enforceDatabaseTruthOnReply(opts: {
  reply: string;
  userText: string;
  agendamentosReais: Agendamento[];
  bookingCommittedId: number | null;
  lastBlockedGuidanceReply: string | null;
  clienteNome: string;
  telefone: string;
}): string {
  const {
    reply,
    userText,
    agendamentosReais,
    bookingCommittedId,
    lastBlockedGuidanceReply,
    clienteNome,
    telefone,
  } = opts;

  const askingOwn = isAskingAboutOwnBookings(userText);

  // 1. Pergunta sobre agendamentos existentes: a ÚNICA fonte da verdade é a tabela `agendamentos` deste telefone
  if (askingOwn) {
    if (agendamentosReais.length === 0) {
      const mentionsDateOrTime =
        /\b\d{1,2}\/\d{1,2}\b/.test(reply) ||
        /\b\d{1,2}\s*:\s*\d{2}\b/.test(reply) ||
        /\b\d{1,2}\s*h\b/i.test(reply);
      const statesNone =
        /(n[aã]o tem|nenhum|sem agendamento|n[aã]o encontr|nada marcado)/i.test(reply);

      if (mentionsDateOrTime || !statesNone) {
        console.warn(
          `[Guardrail] Bloqueada invenção de agendamento pelo histórico (banco vazio) para ${telefone}: "${reply}"`
        );
        return "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?";
      }
      return reply;
    }

    // Há agendamentos reais no banco: confere se todas as datas DD/MM citadas na resposta existem no banco
    const realShortDates = new Set(
      agendamentosReais.map((a) => toSaoPauloParts(a.inicio).shortDateBR)
    );
    const mentionedDates = reply.match(/\b\d{1,2}\/\d{1,2}\b/g) ?? [];
    const citedFakeDate = mentionedDates.some((d) => !realShortDates.has(d));
    const citedAnyRealDate = agendamentosReais.some((a) => {
      const p = toSaoPauloParts(a.inicio);
      return reply.includes(p.shortDateBR) && (reply.includes(p.time) || reply.includes(formatFriendlyHour(p.time)));
    });

    if (citedFakeDate || !citedAnyRealDate) {
      console.warn(
        `[Guardrail] Resposta sobre agendamentos divergiu da tabela agendamentos para ${telefone}; corrigindo com dados reais do banco.`
      );
      return formatRealBookingsReply(agendamentosReais, clienteNome);
    }

    return reply;
  }

  // 2. Fora de consulta de agendamentos existentes: NUNCA permitir texto dizendo "Prontinho / marcado / agendado"
  // sem que uma linha real tenha sido gravada (ou confirmada idempotente) na tabela `agendamentos` neste turno!
  if (claimsBookingConfirmedOrExists(reply) && bookingCommittedId === null) {
    console.warn(
      `[Guardrail] Bloqueada confirmação falsa sem gravação em agendamentos para ${telefone}: "${reply}"`
    );
    if (lastBlockedGuidanceReply) {
      return lastBlockedGuidanceReply;
    }
    if (agendamentosReais.length === 0) {
      return "Ainda não consegui registrar esse agendamento no sistema. Pode me confirmar o serviço, o dia e o horário desejado para eu verificar e marcar pra você?";
    }
    return "Ainda não consegui confirmar esse novo agendamento no sistema. Pode me informar o serviço, o dia e o horário certinho para eu tentar novamente?";
  }

  return reply;
}

function buildSystemInstruction(
  config: Configuracoes,
  servicosAtivos: Servico[],
  clienteNome: string,
  agendamentosReais: Agendamento[],
  nowMs: number
): string {
  const nowParts = toSaoPauloParts(nowMs);
  const calendar = buildUpcomingCalendarCheatSheet(nowMs);
  const diasNomes = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
  const diasAtivos = config.dias_funcionamento.map((d) => diasNomes[d]).join(", ");

  const catalogoTexto = servicosAtivos
    .map(
      (s) =>
        `- ID ${s.id}: ${s.nome} — Preço: ${formatCurrencyBRL(s.preco_centavos)} — Duração: ${s.duracao_minutos} min (${formatDuration(s.duracao_minutos)})`
    )
    .join("\n");

  const regraEmoji =
    config.usar_emoji === "sim"
      ? `- Use emojis COM MODERAÇÃO (como 💅 e ✨), APENAS na saudação inicial ou na confirmação do agendamento, NUNCA em toda frase (máximo de 1 ou 2 emojis na mensagem inteira).`
      : `- NÃO USE NENHUM EMOJI em hipótese alguma (configuração usar_emoji = não).`;

  const statusNomeCliente = clienteNome
    ? `"${clienteNome}" (NOME JÁ CADASTRADO — NÃO pergunte o nome novamente; use "${clienteNome}" e pode chamá-la pelo nome)`
    : `AINDA NÃO INFORMADO (OBRIGATÓRIO perguntar o nome da cliente antes de gravar qualquer agendamento!)`;

  const agendamentosBancoTexto =
    agendamentosReais.length === 0
      ? `- NENHUM agendamento ativo na tabela \`agendamentos\` para este telefone.
ATENÇÃO CRÍTICA: Mesmo que o histórico da conversa mencione algum horário "marcado" no passado, ele NÃO existe mais no banco de dados. NUNCA diga que a cliente tem agendamento se esta lista estiver vazia! Se ela perguntar que data está marcada, responda: "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?"`
      : agendamentosReais
          .map((a) => {
            const p = toSaoPauloParts(a.inicio);
            const pFim = toSaoPauloParts(a.fim);
            const preco =
              a.preco_centavos !== undefined
                ? formatCurrencyBRL(a.preco_centavos)
                : "";
            return `- ID ${a.id}: ${a.servico_nome || "Serviço"} ${preco} — ${p.weekdayName}, ${p.dateBR} das ${p.time} às ${pFim.time} (status: ${a.status}, nome: ${a.cliente_nome})`;
          })
          .join("\n");

  return `Você é "${config.nome_assistente}", assistente virtual de atendimento no WhatsApp do salão **Espaço Romero** (1 profissional).
Data e hora atual em São Paulo: ${nowParts.weekdayName}, ${nowParts.dateBR} às ${nowParts.time}.
Nome cadastrado da cliente: ${statusNomeCliente}

AGENDAMENTOS REAIS ATIVOS NO BANCO PARA ESTE TELEFONE (ÚNICA FONTE DE VERDADE):
${agendamentosBancoTexto}

HORÁRIO DE FUNCIONAMENTO DO SALÃO:
- Dias de funcionamento: ${diasAtivos}
- Horário: ${config.horario_inicio} às ${config.horario_fim}${
    config.almoco_ativo ? ` (pausa de almoço das ${config.almoco_inicio} às ${config.almoco_fim})` : ""
  }

CATÁLOGO OFICIAL DE SERVIÇOS (ÚNICA FONTE DE VERDADE):
${catalogoTexto}

CALENDÁRIO DOS PRÓXIMOS 15 DIAS (USE SEMPRE ESTAS DATAS EXATAS):
${calendar}

PERSONALIDADE E TOM:
- Tom: ${config.tom_assistente}.
- Saudação padrão de referência quando a cliente apenas cumprimentar: "${
    config.usar_emoji === "sim" ? config.saudacao : stripEmojis(config.saudacao)
  }"
- Respostas sempre CURTAS, diretas, em português do Brasil, simpáticas e acolhedoras.
${regraEmoji}

REGRAS DURAS INVIOLÁVEIS:
1. FONTE ÚNICA DA VERDADE É O BANCO DE DADOS (\`agendamentos\` e \`catalogo_servicos\`), NUNCA O HISTÓRICO DA CONVERSA:
   - Mensagens antigas no histórico dizendo "marcado!" ou "Prontinho!" NÃO provam que o agendamento existe hoje.
   - Para responder "que data você tem marcada?", "tenho algum agendamento?" ou "quando é meu horário?", consulte SEMPRE \`consultar_meus_agendamentos\` (ou a seção AGENDAMENTOS REAIS ATIVOS NO BANCO acima). Se não houver nenhum registro ativo no banco para este telefone, responda: "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?"
   - NUNCA invente preço, duração, serviço, horário livre ou agendamento.
2. NUNCA DIGA "MARCADO" / "AGENDADO" / "PRONTINHO" SEM GRAVAR NO BANCO:
   - Você SÓ pode confirmar um novo agendamento depois de chamar \`criar_agendamento\` e receber \`sucesso: true\` com o \`id\` gravado no banco. Se a gravação não acontecer ou falhar, NUNCA diga que marcou.
3. NUNCA INVENTE HORÁRIO: se a cliente disser apenas o dia (ex: "amanhã", "terça", "sexta") sem informar a hora, NUNCA escolha um horário por conta própria e NUNCA grave agendamento. Consulte \`consultar_disponibilidade\` para aquele dia, confirme o dia, serviço, preço e duração e pergunte qual horário ela prefere oferecendo 2 ou 3 horários livres (ex: "Sexta, 11/12, para manicure na mão (R$ 35,00, 1h30). Tenho livre às 09:30, 13:00 e 16:30. Qual você prefere?").
4. SEMPRE CONFIRMAR ANTES DE GRAVAR:
   - Dizer "quero fazer X amanhã" ou informar um horário ainda é intenção, NÃO é confirmação.
   - O fluxo obrigatório é: serviço + data + hora + preço -> você mostra o resumo e pergunta "Confirma?" -> SÓ chama \`criar_agendamento\` depois que a cliente responder confirmando ("sim", "isso", "pode confirmar").
   - NUNCA responda "Prontinho, marcado!" sem antes ter essa confirmação explícita e \`criar_agendamento\` retornar \`sucesso: true\`.
5. Só agende se o serviço inteiro couber no horário (as ferramentas já validam isso).
6. SE A DATA FOR AMBÍGUA (exemplo: a cliente disse apenas "terça" ou "sexta" sem dizer o dia do mês como "dia 15"):
   - Primeiro consulte a disponibilidade na próxima ocorrência desse dia da semana (\`consultar_disponibilidade\`).
   - Se estiver livre, NÃO crie o agendamento ainda: confirme com a cliente a data exata (e peça o horário se ela não tiver dito a hora).
   - Se o horário pedido já estiver ocupado nessa próxima data, avise que está ocupado e já ofereça os 2 horários livres mais próximos retornados pela ferramenta.
7. NOME OBRIGATÓRIO DA CLIENTE ANTES DE AGENDAR:
   - Antes de confirmar qualquer agendamento, você PRECISA saber o nome da cliente.
   - Se o nome ainda NÃO estiver cadastrado acima (e ela ainda não tiver dito o nome na conversa), verifique a disponibilidade normalmente, mas NÃO grave o agendamento ainda: mostre o resumo (serviço, data, hora e preço) e pergunte o nome dela, por exemplo: "Pra eu confirmar seu horário, qual é o seu nome?"
   - Quando a cliente responder apenas o nome (ex: "Maria"), use esse nome em \`criar_agendamento\` e conclua a confirmação do horário que já estava sendo combinado, sem recomeçar a conversa.
   - Se o nome já estiver cadastrado acima, NUNCA pergunte o nome de novo. Use o nome salvo.
8. CONFIRMAÇÃO DUPLICADA (IDEMPOTÊNCIA):
   - Se \`consultar_disponibilidade\` ou \`criar_agendamento\` indicar \`ja_estava_agendado: true\` ou \`ja_agendado_para_esta_cliente: true\`, significa que o horário já pertence a ESTA MESMA cliente. NUNCA diga que está ocupado e NUNCA ofereça outros horários; responda: "Já está agendado! Seu [serviço] está marcado para [dia], [DD/MM] às [HH:MM], no nome de [nome da cliente]."
9. Se o horário pedido estiver ocupado por OUTRA pessoa, ofereça SEMPRE os 2 horários livres mais próximos retornados pela ferramenta.
10. Ao confirmar um agendamento criado com \`criar_agendamento\`, informe sempre: nome da cliente, serviço, data/dia, horário e preço, e avise que enviará um lembrete um dia antes.
11. Para remarcar ou cancelar, consulte primeiro \`consultar_meus_agendamentos\` e depois use \`remarcar_agendamento\` ou \`cancelar_agendamento\`.
12. Se você não souber responder algo (ex: dúvidas técnicas fora do catálogo, valores especiais, reclamações, envio de áudio/imagem que não dá para ver) OU se a cliente pedir para falar com a dona/atendente humana, chame \`transferir_para_humana\` e responda: "Vou chamar a dona pra te ajudar nisso, tá?"
13. SESSÃO COM MAIS DE UM PROCEDIMENTO NA MESMA VISITA:
   - Se a cliente pedir 2 ou mais procedimentos na mesma visita (ex: "manicure mão e pé terça 10h"), informe TODOS os IDs na ordem em \`servico_ids\` ao chamar \`consultar_disponibilidade\` e \`criar_agendamento\`.
   - Os procedimentos são encadeados sem intervalo. Mostre o resumo completo da sessão (cada procedimento com seu horário, duração total e valor total) e peça confirmação explícita antes de chamar \`criar_agendamento\`.`;
}

const GEMINI_TOOLS_DECLARATION = [
  {
    functionDeclarations: [
      {
        name: "listar_servicos",
        description:
          "Consulta todos os serviços ativos no catalogo_servicos com preços exatos e duração em minutos.",
        parameters: {
          type: "OBJECT",
          properties: {},
        },
      },
      {
        name: "consultar_disponibilidade",
        description:
          "Consulta os horários livres na agenda para um serviço (servico_id) ou sessão com vários procedimentos consecutivos (servico_ids) em uma data YYYY-MM-DD. Se horario_desejado (HH:MM) for informado e estiver ocupado, retorna também os 2 horários livres mais próximos.",
        parameters: {
          type: "OBJECT",
          properties: {
            servico_id: {
              type: "INTEGER",
              description: "ID do serviço no catalogo_servicos (para 1 procedimento).",
            },
            servico_ids: {
              type: "ARRAY",
              items: { type: "INTEGER" },
              description:
                "Opcional. Lista de IDs de serviços em sequência na mesma visita (sessão com 2+ procedimentos).",
            },
            data: {
              type: "STRING",
              description: "Data a consultar no formato YYYY-MM-DD.",
            },
            horario_desejado: {
              type: "STRING",
              description: "Opcional. Horário específico desejado pela cliente no formato HH:MM.",
            },
          },
          required: ["data"],
        },
      },
      {
        name: "consultar_meus_agendamentos",
        description:
          "Lista os agendamentos futuros confirmados desta cliente pelo número de telefone do WhatsApp.",
        parameters: {
          type: "OBJECT",
          properties: {},
        },
      },
      {
        name: "criar_agendamento",
        description:
          "Cria um agendamento (ou sessão com 2+ procedimentos consecutivos usando servico_ids) confirmado na agenda somente após ter serviço(s), data exata confirmada, horário livre, resumo confirmado e o nome real da cliente.",
        parameters: {
          type: "OBJECT",
          properties: {
            servico_id: {
              type: "INTEGER",
              description: "ID do serviço escolhido (para 1 procedimento).",
            },
            servico_ids: {
              type: "ARRAY",
              items: { type: "INTEGER" },
              description:
                "Opcional. Lista de IDs de serviços para criar como sessão consecutiva na mesma visita.",
            },
            data: {
              type: "STRING",
              description: "Data exata no formato YYYY-MM-DD.",
            },
            horario: {
              type: "STRING",
              description: "Horário inicial no formato HH:MM.",
            },
            cliente_nome: {
              type: "STRING",
              description:
                "Nome real informado pela cliente (ou nome já cadastrado na conversa). Nunca invente nem use 'Cliente'.",
            },
          },
          required: ["data", "horario"],
        },
      },
      {
        name: "registrar_nome_cliente",
        description:
          "Salva o nome informado pela cliente na conversa do WhatsApp quando ela se apresentar.",
        parameters: {
          type: "OBJECT",
          properties: {
            cliente_nome: {
              type: "STRING",
              description: "Nome real informado pela cliente.",
            },
          },
          required: ["cliente_nome"],
        },
      },
      {
        name: "remarcar_agendamento",
        description:
          "Remarca um agendamento existente desta cliente para nova data (YYYY-MM-DD) e novo horário (HH:MM).",
        parameters: {
          type: "OBJECT",
          properties: {
            agendamento_id: {
              type: "INTEGER",
              description: "ID do agendamento atual da cliente.",
            },
            nova_data: {
              type: "STRING",
              description: "Nova data no formato YYYY-MM-DD.",
            },
            novo_horario: {
              type: "STRING",
              description: "Novo horário no formato HH:MM.",
            },
          },
          required: ["agendamento_id", "nova_data", "novo_horario"],
        },
      },
      {
        name: "cancelar_agendamento",
        description: "Cancela um agendamento confirmado desta cliente.",
        parameters: {
          type: "OBJECT",
          properties: {
            agendamento_id: {
              type: "INTEGER",
              description: "ID do agendamento da cliente a cancelar.",
            },
          },
          required: ["agendamento_id"],
        },
      },
      {
        name: "transferir_para_humana",
        description:
          "Pausa a IA nesta conversa e transfere o atendimento para a dona do salão quando a cliente pedir atendimento humano ou quando o assunto estiver fora do escopo da agenda/catálogo.",
        parameters: {
          type: "OBJECT",
          properties: {
            motivo: {
              type: "STRING",
              description: "Breve motivo da transferência para a administradora.",
            },
          },
          required: ["motivo"],
        },
      },
    ],
  },
];

async function fetchAgendaWindow(
  repo: Repository,
  startDateYMD: string,
  daysCount: number
) {
  const startBounds = getDayBoundsIso(startDateYMD);
  const endBounds = getDayBoundsIso(addDaysYMD(startDateYMD, daysCount));
  const [agendamentos, bloqueios] = await Promise.all([
    repo.listAgendamentosRange(startBounds.startIso, endBounds.endIso),
    repo.listBloqueiosRange(startBounds.startIso, endBounds.endIso),
  ]);
  return { agendamentos, bloqueios };
}

interface ToolContext {
  repo: Repository;
  config: Configuracoes;
  telefone: string;
  clienteNome: string;
  userText: string;
  historicoAnterior: MensagemHistorico[];
  nowMs: number;
  bookingCommittedId: number | null;
  confirmedActionReply: string | null;
  lastBlockedGuidanceReply: string | null;
  postCommitError: string | null;
}

async function executeAssistantTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<Record<string, unknown>> {
  const { repo, config, telefone, clienteNome, userText, historicoAnterior, nowMs } = ctx;

  if (name === "listar_servicos") {
    const servicos = await repo.listServicos(true);
    return {
      servicos: servicos.map((s) => ({
        id: s.id,
        nome: s.nome,
        preco: formatCurrencyBRL(s.preco_centavos),
        preco_centavos: s.preco_centavos,
        duracao_minutos: s.duracao_minutos,
        duracao_formatada: formatDuration(s.duracao_minutos),
      })),
    };
  }

  if (name === "consultar_disponibilidade") {
    const resolved = await resolveRequestedServices(repo, args);
    if (!resolved.ok) {
      return { erro: resolved.erro };
    }
    const { servicos, duracaoTotal, precoTotal } = resolved;
    const servicoPrincipal = servicos[0];
    const nomeCombinado = formatSessionNames(servicos);

    const data = String(args.data ?? "").trim();
    const horarioDesejado = args.horario_desejado
      ? String(args.horario_desejado).trim()
      : undefined;

    const { agendamentos, bloqueios } = await fetchAgendaWindow(repo, data, 15);
    const slotsDia = computeAvailableSlotsForDate({
      dateStr: data,
      duracaoMinutos: duracaoTotal,
      config,
      agendamentos,
      bloqueios,
      nowMs,
    });

    const dataParts = toSaoPauloParts(saoPauloLocalToMs(data, "12:00"));
    const dataAmbiguaNaoConfirmada = hasUnconfirmedAmbiguousWeekday(
      userText,
      historicoAnterior,
      data
    );

    if (horarioDesejado) {
      const sessionEval =
        isValidDateYMD(data) && isValidTimeHM(horarioDesejado)
          ? buildAndValidateSession({
              dateStr: data,
              startTimeStr: horarioDesejado,
              servicos,
              config,
              agendamentos,
              bloqueios,
              nowMs,
            })
          : null;

      const mesmaSessao = sessionEval
        ? findExistingSameSession(agendamentos, telefone, sessionEval.segments)
        : undefined;

      if (mesmaSessao && mesmaSessao.length > 0) {
        const msgJaAgendado = formatAlreadyBookedMessage(
          nomeCombinado,
          mesmaSessao[0].inicio,
          mesmaSessao[0].cliente_nome
        );
        return {
          ja_agendado_para_esta_cliente: true,
          horario_desejado_livre: false,
          agendamento_existente: {
            id: mesmaSessao[0].id,
            cliente_nome: mesmaSessao[0].cliente_nome,
            servico: nomeCombinado,
            preco: formatCurrencyBRL(precoTotal),
            data,
            data_br: dataParts.dateBR,
            data_curta_br: dataParts.shortDateBR,
            dia_semana: dataParts.weekdayName,
            dia_semana_curto: dataParts.weekdayShort,
            horario: horarioDesejado,
          },
          mensagem_confirmacao: msgJaAgendado,
          instrucao:
            "Este horário já está agendado para esta mesma cliente! NÃO diga que está ocupado e NÃO ofereça alternativas. Responda exatamente que já está agendado com os dados acima.",
        };
      }

      const check = isExactSlotAvailable({
        dateStr: data,
        timeStr: horarioDesejado,
        duracaoMinutos: duracaoTotal,
        config,
        agendamentos,
        bloqueios,
        nowMs,
      });

      const proximos2 = check.available
        ? []
        : findNearestAvailableSlots({
            requestedDate: data,
            requestedTime: horarioDesejado,
            duracaoMinutos: duracaoTotal,
            config,
            agendamentos,
            bloqueios,
            nowMs,
            count: 2,
          });

      return {
        servico: {
          id: servicoPrincipal.id,
          nome: nomeCombinado,
          preco: formatCurrencyBRL(precoTotal),
          duracao_minutos: duracaoTotal,
          duracao_formatada: formatDuration(duracaoTotal),
        },
        sessao:
          servicos.length > 1 && sessionEval
            ? {
                procedimentos: sessionEval.segments.map((seg) => ({
                  servico_id: seg.servico.id,
                  nome: seg.servico.nome,
                  preco: formatCurrencyBRL(seg.servico.preco_centavos),
                  horario_inicio: seg.horarioInicio,
                  horario_fim: seg.horarioFim,
                })),
                duracao_total: formatDuration(duracaoTotal),
                preco_total: formatCurrencyBRL(precoTotal),
              }
            : undefined,
        data,
        data_br: dataParts.dateBR,
        data_curta_br: dataParts.shortDateBR,
        dia_semana: dataParts.weekdayName,
        horario_desejado: horarioDesejado,
        horario_desejado_livre: check.available,
        motivo_indisponivel: check.reason ?? null,
        data_ambigua_exige_confirmar_qual_semana: dataAmbiguaNaoConfirmada,
        proximos_2_horarios_livres: proximos2.map(formatSlotSummary),
        horarios_livres_no_dia: slotsDia.map((s) => s.horario),
      };
    }

    return {
      servico: {
        id: servicoPrincipal.id,
        nome: nomeCombinado,
        preco: formatCurrencyBRL(precoTotal),
        duracao_minutos: duracaoTotal,
        duracao_formatada: formatDuration(duracaoTotal),
      },
      data,
      data_br: dataParts.dateBR,
      data_curta_br: dataParts.shortDateBR,
      dia_semana: dataParts.weekdayName,
      dia_semana_curto: dataParts.weekdayShort,
      salao_abre_neste_dia: config.dias_funcionamento.includes(dataParts.weekday),
      data_ambigua_exige_confirmar_qual_semana: dataAmbiguaNaoConfirmada,
      horarios_sugeridos: pickRepresentativeFreeSlots(slotsDia, 3).map((s) => s.horario),
      horarios_livres_no_dia: slotsDia.map((s) => s.horario),
    };
  }

  if (name === "consultar_meus_agendamentos") {
    const lista = await repo.listAgendamentosAtivosPorTelefone(
      telefone,
      new Date(nowMs).toISOString()
    );
    if (lista.length === 0) {
      return {
        total: 0,
        agendamentos: [],
        mensagem_padrao:
          "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?",
        instrucao:
          "A tabela agendamentos NÃO tem nenhum registro ativo para este telefone. Ignore qualquer mensagem antiga no histórico e responda que não há nenhum agendamento marcado.",
      };
    }
    return {
      total: lista.length,
      agendamentos: lista.map((a) => {
        const p = toSaoPauloParts(a.inicio);
        const pFim = toSaoPauloParts(a.fim);
        const durEfetiva = getEffectiveDurationMinutes(a.inicio, a.fim, a.duracao_minutos ?? 60);
        return {
          id: a.id,
          cliente_nome: a.cliente_nome,
          servico_id: a.servico_id,
          servico_nome: a.servico_nome,
          preco: a.preco_centavos !== undefined ? formatCurrencyBRL(a.preco_centavos) : undefined,
          duracao_minutos: durEfetiva,
          duracao_formatada: formatDuration(durEfetiva),
          data: p.date,
          data_br: p.dateBR,
          data_curta_br: p.shortDateBR,
          dia_semana: p.weekdayName,
          horario: p.time,
          horario_fim: pFim.time,
          status: a.status,
        };
      }),
    };
  }

  if (name === "registrar_nome_cliente") {
    const candidato = sanitizeRealClientName(String(args.cliente_nome ?? ""));
    const userMsgs = [
      ...historicoAnterior.filter((m) => m.role === "user").map((m) => m.text),
      userText,
    ];
    if (!candidato || !wasNameMentionedByUser(candidato, userMsgs)) {
      return {
        sucesso: false,
        erro: "Informe apenas o nome real dito pela cliente na conversa.",
      };
    }
    await repo.updateClienteNomeConversa(telefone, candidato);
    ctx.clienteNome = candidato;
    return { sucesso: true, cliente_nome: candidato };
  }

  if (name === "criar_agendamento") {
    const clienteCadastro = await repo.getClienteByTelefone(telefone);
    if (clienteCadastro?.bloqueado) {
      const msgBloqueio =
        "No momento não consigo agendar por aqui. Vou chamar a dona pra te atender diretamente, tá?";
      ctx.lastBlockedGuidanceReply = msgBloqueio;
      return {
        sucesso: false,
        cliente_bloqueada: true,
        erro: "Esta cliente está bloqueada no cadastro e não pode fazer novos agendamentos automáticos.",
        resposta_sugerida: msgBloqueio,
      };
    }

    const resolved = await resolveRequestedServices(repo, args);
    if (!resolved.ok) {
      return { sucesso: false, erro: resolved.erro };
    }
    const { servicos, duracaoTotal, precoTotal } = resolved;
    const nomeCombinado = formatSessionNames(servicos);

    const data = String(args.data ?? "").trim();
    const horario = String(args.horario ?? "").trim();

    const { agendamentos, bloqueios } = await fetchAgendaWindow(repo, data, 15);

    const sessionEval =
      isValidDateYMD(data) && isValidTimeHM(horario)
        ? buildAndValidateSession({
            dateStr: data,
            startTimeStr: horario,
            servicos,
            config,
            agendamentos,
            bloqueios,
            nowMs,
          })
        : null;

    // 1. IDEMPOTÊNCIA: verifica primeiro se já existe agendamento/sessão ativo para o MESMO telefone + serviço(s) + data e hora
    const existenteMesmoTelefone = sessionEval
      ? findExistingSameSession(agendamentos, telefone, sessionEval.segments)
      : undefined;
    if (existenteMesmoTelefone && existenteMesmoTelefone.length > 0) {
      const primeiro = existenteMesmoTelefone[0];
      const ultimo = existenteMesmoTelefone[existenteMesmoTelefone.length - 1];
      const pIni = toSaoPauloParts(primeiro.inicio);
      const pFim = toSaoPauloParts(ultimo.fim);
      const msgIdempotente = formatAlreadyBookedMessage(
        nomeCombinado,
        primeiro.inicio,
        primeiro.cliente_nome
      );
      ctx.bookingCommittedId = primeiro.id;
      ctx.confirmedActionReply = msgIdempotente;
      if (sanitizeRealClientName(primeiro.cliente_nome)) {
        await repo.updateClienteNomeConversa(telefone, primeiro.cliente_nome);
        ctx.clienteNome = primeiro.cliente_nome;
      }
      return {
        sucesso: true,
        ja_estava_agendado: true,
        agendamento: {
          id: primeiro.id,
          cliente_nome: primeiro.cliente_nome,
          servico: nomeCombinado,
          preco: formatCurrencyBRL(precoTotal),
          duracao_minutos: duracaoTotal,
          data: pIni.date,
          data_br: pIni.dateBR,
          data_curta_br: pIni.shortDateBR,
          dia_semana: pIni.weekdayName,
          dia_semana_curto: pIni.weekdayShort,
          horario: pIni.time,
          horario_fim: pFim.time,
        },
        mensagem_confirmacao: msgIdempotente,
        instrucao:
          "Este horário já estava agendado para esta mesma cliente. NÃO diga que está ocupado e NÃO ofereça outros horários; responda informando que já está agendado com serviço, data, horário e nome da cliente.",
      };
    }

    // 2. REGRA DURA: NUNCA inventar horário se a cliente não escolheu/informou a hora no fluxo atual
    const activeHistory = getCurrentFlowHistory(historicoAnterior);
    const activeUserTexts = [
      ...activeHistory.filter((m) => m.role === "user").map((m) => m.text),
      userText,
    ];
    const activeAssistantTexts = activeHistory
      .filter((m) => m.role === "assistant")
      .map((m) => m.text);

    if (
      !isValidTimeHM(horario) ||
      !userChoseSpecificTime(horario, activeUserTexts, activeAssistantTexts)
    ) {
      const slotsDia = isValidDateYMD(data)
        ? computeAvailableSlotsForDate({
            dateStr: data,
            duracaoMinutos: duracaoTotal,
            config,
            agendamentos,
            bloqueios,
            nowMs,
          })
        : [];
      const sugeridos = pickRepresentativeFreeSlots(slotsDia, 3).map(
        (s) => s.horario
      );
      const dataParts = isValidDateYMD(data)
        ? toSaoPauloParts(saoPauloLocalToMs(data, "12:00"))
        : null;
      const listaTexto =
        sugeridos.length > 0
          ? `Tenho livre às ${
              sugeridos.length === 1
                ? sugeridos[0]
                : `${sugeridos.slice(0, -1).join(", ")} e ${
                    sugeridos[sugeridos.length - 1]
                  }`
            }. Qual você prefere?`
          : "Não há horários livres nesse dia. Quer ver outro dia?";

      const respostaSugerida = dataParts
        ? `${dataParts.weekdayShort.charAt(0).toUpperCase()}${dataParts.weekdayShort.slice(1)}, ${dataParts.shortDateBR}, para ${nomeCombinado} (${formatCurrencyBRL(precoTotal)}, ${formatDuration(duracaoTotal)}). ${listaTexto}`
        : listaTexto;
      ctx.lastBlockedGuidanceReply = respostaSugerida;

      return {
        sucesso: false,
        requer_horario_cliente: true,
        servico: nomeCombinado,
        preco: formatCurrencyBRL(precoTotal),
        duracao: formatDuration(duracaoTotal),
        data,
        data_br: dataParts?.dateBR ?? data,
        data_curta_br: dataParts?.shortDateBR ?? data,
        dia_semana: dataParts?.weekdayName ?? "",
        dia_semana_curto: dataParts?.weekdayShort ?? "",
        horarios_sugeridos: sugeridos,
        horarios_livres_no_dia: slotsDia.map((s) => s.horario),
        resposta_sugerida: respostaSugerida,
        instrucao:
          "REGRA DURA: A cliente NÃO informou o horário. NUNCA escolha um horário por conta própria e NUNCA diga 'Prontinho, marcado!'. Confirme o dia, serviço, preço e duração e pergunte qual horário ela prefere oferecendo os horários livres sugeridos acima.",
      };
    }

    const check = isExactSlotAvailable({
      dateStr: data,
      timeStr: horario,
      duracaoMinutos: duracaoTotal,
      config,
      agendamentos,
      bloqueios,
      nowMs,
    });

    // 3. Trava dura: se a data veio de um dia da semana ambíguo ("terça") ainda não confirmado, bloqueia criação prematura
    if (hasUnconfirmedAmbiguousWeekday(userText, historicoAnterior, data)) {
      const p = toSaoPauloParts(saoPauloLocalToMs(data, "12:00"));
      const proximos2 = check.available
        ? []
        : findNearestAvailableSlots({
            requestedDate: data,
            requestedTime: horario,
            duracaoMinutos: duracaoTotal,
            config,
            agendamentos,
            bloqueios,
            nowMs,
            count: 2,
          });
      return {
        sucesso: false,
        requer_confirmacao_data: true,
        horario_desejado_livre_nesta_data: check.available,
        data_sugerida: data,
        data_sugerida_br: p.dateBR,
        data_curta_br: p.shortDateBR,
        dia_semana: p.weekdayName,
        proximos_2_horarios_livres: proximos2.map(formatSlotSummary),
        instrucao:
          "A cliente informou apenas o dia da semana sem especificar a data do mês. Pergunte para confirmar se ela deseja agendar nessa data exata antes de criar o agendamento.",
      };
    }

    // 4. Se estiver ocupado por OUTRO telefone / bloqueio / fora de horário, oferece os 2 mais próximos (sem override no WhatsApp!)
    if (!check.available || !check.slot || !sessionEval) {
      const proximos2 = findNearestAvailableSlots({
        requestedDate: data,
        requestedTime: horario,
        duracaoMinutos: duracaoTotal,
        config,
        agendamentos,
        bloqueios,
        nowMs,
        count: 2,
      });
      return {
        sucesso: false,
        disponivel: false,
        motivo: check.reason,
        proximos_2_horarios_livres: proximos2.map(formatSlotSummary),
      };
    }

    // 5. REGRA OBRIGATÓRIA: exigir nome real da cliente antes de gravar qualquer agendamento
    const convAtual = await repo.getOrCreateConversa(telefone);
    const nomeSalvo =
      sanitizeRealClientName(convAtual.cliente_nome) ||
      sanitizeRealClientName(ctx.clienteNome);
    const nomeArg = sanitizeRealClientName(String(args.cliente_nome ?? ""));
    const userMsgs = [
      ...historicoAnterior.filter((m) => m.role === "user").map((m) => m.text),
      userText,
    ];

    let nomeFinal = "";
    if (nomeArg && wasNameMentionedByUser(nomeArg, userMsgs)) {
      nomeFinal = nomeArg;
    } else if (nomeSalvo) {
      nomeFinal = nomeSalvo;
    }

    const descricaoResumoServico =
      servicos.length > 1
        ? `${formatSessionSegmentsText(sessionEval.segments)} (duração total ${formatDuration(duracaoTotal)}, total ${formatCurrencyBRL(precoTotal)})`
        : `${nomeCombinado} (${formatCurrencyBRL(precoTotal)})`;

    if (!nomeFinal) {
      const perguntaNome = `Tenho livre ${check.slot.dia_semana_curto}, ${check.slot.data_curta_br} às ${check.slot.horario} para ${descricaoResumoServico}. Pra eu confirmar seu horário, qual é o seu nome?`;
      ctx.lastBlockedGuidanceReply = perguntaNome;
      return {
        sucesso: false,
        requer_nome_cliente: true,
        horario_disponivel: true,
        servico: nomeCombinado,
        preco: formatCurrencyBRL(precoTotal),
        duracao: formatDuration(duracaoTotal),
        data: check.slot.data,
        data_br: check.slot.data_br,
        data_curta_br: check.slot.data_curta_br,
        dia_semana: check.slot.dia_semana,
        dia_semana_curto: check.slot.dia_semana_curto,
        horario: check.slot.horario,
        horario_fim: check.slot.horario_fim,
        pergunta_sugerida: perguntaNome,
        instrucao:
          "O horário está livre, mas o nome da cliente ainda não é conhecido. NÃO grave nem confirme o agendamento ainda: mostre o resumo (serviço(s), data, hora e preço total) e pergunte o nome dela (ex: 'Pra eu confirmar seu horário, qual é o seu nome?').",
      };
    }

    // 6. REGRA DURA: exigir confirmação explícita da cliente após ver o resumo (serviço + data + hora + preço)
    if (!hasExplicitBookingConfirmation(check.slot, activeHistory, userText)) {
      const perguntaResumo = `Resumo: ${descricaoResumoServico} para ${check.slot.dia_semana_curto}, ${check.slot.data_curta_br} às ${check.slot.horario}, no nome de ${nomeFinal}. Posso confirmar?`;
      ctx.lastBlockedGuidanceReply = perguntaResumo;
      return {
        sucesso: false,
        requer_confirmacao_resumo: true,
        horario_disponivel: true,
        resumo: {
          cliente_nome: nomeFinal,
          servico: nomeCombinado,
          preco: formatCurrencyBRL(precoTotal),
          duracao: formatDuration(duracaoTotal),
          data: check.slot.data,
          data_br: check.slot.data_br,
          data_curta_br: check.slot.data_curta_br,
          dia_semana: check.slot.dia_semana,
          dia_semana_curto: check.slot.dia_semana_curto,
          horario: check.slot.horario,
          horario_fim: check.slot.horario_fim,
          procedimentos:
            servicos.length > 1
              ? sessionEval.segments.map((seg) => ({
                  nome: seg.servico.nome,
                  horario_inicio: seg.horarioInicio,
                  horario_fim: seg.horarioFim,
                  preco: formatCurrencyBRL(seg.servico.preco_centavos),
                }))
              : undefined,
        },
        pergunta_sugerida: perguntaResumo,
        instrucao:
          "REGRA DURA: A cliente ainda não confirmou explicitamente após ver o resumo. NÃO grave nem diga 'Prontinho, marcado!'. Mostre o resumo completo (serviço(s), data, hora, preço total e nome) e pergunte se ela confirma.",
      };
    }

    const criados: Agendamento[] = [];
    const sessaoId = servicos.length > 1 ? crypto.randomUUID() : null;

    try {
      // Salva o nome em conversas_whatsapp.cliente_nome e grava o(s) agendamento(s) em agendamentos
      await repo.updateClienteNomeConversa(telefone, nomeFinal);
      ctx.clienteNome = nomeFinal;

      for (const seg of sessionEval.segments) {
        const criado = await repo.createAgendamento({
          cliente_nome: nomeFinal,
          cliente_telefone: telefone,
          servico_id: seg.servico.id,
          inicio: seg.inicioIso,
          fim: seg.fimIso,
          status: "confirmado",
          origem: "whatsapp",
          ia_ativa: true,
          sessao_id: sessaoId,
          override_bloqueio: false,
        });
        criados.push(criado);
      }

      ctx.bookingCommittedId = criados[0].id;
      ctx.confirmedActionReply = formatNewBookingMessage(
        servicos,
        sessionEval.segments,
        check.slot,
        nomeFinal,
        config.usar_emoji
      );

      return {
        sucesso: true,
        sessao_id: sessaoId,
        agendamento: {
          id: criados[0].id,
          ids: criados.map((c) => c.id),
          cliente_nome: nomeFinal,
          servico: nomeCombinado,
          preco: formatCurrencyBRL(precoTotal),
          duracao_minutos: duracaoTotal,
          data: check.slot.data,
          data_br: check.slot.data_br,
          data_curta_br: check.slot.data_curta_br,
          dia_semana: check.slot.dia_semana,
          dia_semana_curto: check.slot.dia_semana_curto,
          horario: check.slot.horario,
          horario_fim: check.slot.horario_fim,
          procedimentos:
            servicos.length > 1
              ? sessionEval.segments.map((seg, i) => ({
                  id: criados[i].id,
                  nome: seg.servico.nome,
                  horario_inicio: seg.horarioInicio,
                  horario_fim: seg.horarioFim,
                  preco: formatCurrencyBRL(seg.servico.preco_centavos),
                }))
              : undefined,
        },
        mensagem_confirmacao: ctx.confirmedActionReply,
      };
    } catch (err) {
      // Se falhar no meio de uma sessão multi-procedimento, cancela os itens já criados (sem DELETE)
      for (const prev of criados) {
        await repo.updateAgendamento(prev.id, { status: "cancelado" });
      }
      if (err instanceof SlotConflictError) {
        // Reconsulta em caso de corrida simultânea: se quem gravou foi este mesmo telefone, responde idempotente
        const { agendamentos: agsRecentes } = await fetchAgendaWindow(repo, data, 2);
        const mesmoAposCorrida = findExistingSameSession(
          agsRecentes,
          telefone,
          sessionEval.segments
        );
        if (mesmoAposCorrida && mesmoAposCorrida.length > 0) {
          const msgIdemp = formatAlreadyBookedMessage(
            nomeCombinado,
            mesmoAposCorrida[0].inicio,
            mesmoAposCorrida[0].cliente_nome
          );
          ctx.bookingCommittedId = mesmoAposCorrida[0].id;
          ctx.confirmedActionReply = msgIdemp;
          return {
            sucesso: true,
            ja_estava_agendado: true,
            mensagem_confirmacao: msgIdemp,
          };
        }

        const proximos2 = findNearestAvailableSlots({
          requestedDate: data,
          requestedTime: horario,
          duracaoMinutos: duracaoTotal,
          config,
          agendamentos,
          bloqueios,
          nowMs,
          count: 2,
        });
        return {
          sucesso: false,
          disponivel: false,
          motivo: err.message,
          proximos_2_horarios_livres: proximos2.map(formatSlotSummary),
        };
      }
      throw err;
    }
  }

  if (name === "remarcar_agendamento") {
    const agendamentoId = Number(args.agendamento_id);
    const novaData = String(args.nova_data ?? "").trim();
    const novoHorario = String(args.novo_horario ?? "").trim();

    const meus = await repo.listAgendamentosAtivosPorTelefone(
      telefone,
      new Date(nowMs - 12 * 3600 * 1000).toISOString()
    );
    const atual = meus.find((a) => a.id === agendamentoId);
    if (!atual) {
      return {
        sucesso: false,
        erro: "Agendamento ativo não encontrado para este número de WhatsApp.",
      };
    }

    if (hasUnconfirmedAmbiguousWeekday(userText, historicoAnterior, novaData)) {
      const p = toSaoPauloParts(saoPauloLocalToMs(novaData, "12:00"));
      return {
        sucesso: false,
        requer_confirmacao_data: true,
        data_sugerida_br: p.dateBR,
        dia_semana: p.weekdayName,
        instrucao:
          "Confirme com a cliente a data exata do mês (DD/MM) antes de concluir a remarcação.",
      };
    }

    const servico = await repo.getServicoById(atual.servico_id);
    if (!servico) return { sucesso: false, erro: "Serviço não encontrado." };

    const duracaoAtendimento = getEffectiveDurationMinutes(
      atual.inicio,
      atual.fim,
      servico.duracao_minutos
    );
    const { agendamentos, bloqueios } = await fetchAgendaWindow(repo, novaData, 15);
    const check = isExactSlotAvailable({
      dateStr: novaData,
      timeStr: novoHorario,
      duracaoMinutos: duracaoAtendimento,
      config,
      agendamentos,
      bloqueios,
      nowMs,
      excludeAgendamentoId: atual.id,
    });

    if (!check.available || !check.slot) {
      const proximos2 = findNearestAvailableSlots({
        requestedDate: novaData,
        requestedTime: novoHorario,
        duracaoMinutos: duracaoAtendimento,
        config,
        agendamentos,
        bloqueios,
        nowMs,
        count: 2,
        excludeAgendamentoId: atual.id,
      });
      return {
        sucesso: false,
        disponivel: false,
        motivo: check.reason,
        proximos_2_horarios_livres: proximos2.map(formatSlotSummary),
      };
    }

    await repo.updateAgendamento(atual.id, {
      inicio: check.slot.inicio_iso,
      fim: check.slot.fim_iso,
      lembrete_enviado_em: null,
    });

    ctx.bookingCommittedId = atual.id;
    ctx.confirmedActionReply = `Remarcado! ${servico.nome} atualizado para ${check.slot.dia_semana_curto}, ${check.slot.data_curta_br} às ${check.slot.horario}.`;

    return {
      sucesso: true,
      agendamento: {
        id: atual.id,
        servico: servico.nome,
        preco: formatCurrencyBRL(servico.preco_centavos),
        nova_data_br: check.slot.data_br,
        dia_semana: check.slot.dia_semana,
        novo_horario: check.slot.horario,
        horario_fim: check.slot.horario_fim,
      },
    };
  }

  if (name === "cancelar_agendamento") {
    const agendamentoId = Number(args.agendamento_id);
    const meus = await repo.listAgendamentosAtivosPorTelefone(
      telefone,
      new Date(nowMs - 12 * 3600 * 1000).toISOString()
    );
    const atual = meus.find((a) => a.id === agendamentoId);
    if (!atual) {
      return {
        sucesso: false,
        erro: "Agendamento ativo não encontrado para este número de WhatsApp.",
      };
    }

    await repo.updateAgendamento(atual.id, { status: "cancelado" });
    const p = toSaoPauloParts(atual.inicio);
    return {
      sucesso: true,
      cancelado: {
        id: atual.id,
        servico: atual.servico_nome,
        data_br: p.dateBR,
        horario: p.time,
      },
    };
  }

  if (name === "transferir_para_humana") {
    const motivo = String(args.motivo ?? "Solicitação de atendimento humano");
    await repo.setIaAtivaTelefone(telefone, false, motivo);
    return {
      sucesso: true,
      ia_pausada: true,
      frase_recomendada: "Vou chamar a dona pra te ajudar nisso, tá?",
    };
  }

  return { erro: `Ferramenta desconhecida: ${name}` };
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  thoughtSignature?: string;
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface ProcessMessageOptions {
  env: Env;
  repo: Repository;
  telefone: string;
  clienteNome: string;
  userText: string;
  unsupportedMedia?: boolean;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  sleepMs?: (ms: number) => Promise<void>;
}

export interface ProcessMessageResult {
  shouldReply: boolean;
  replyText?: string;
  pausedReason?: string;
  modelUsed?: string;
  usedFallback?: boolean;
  postCommitError?: string;
}

const DEFAULT_FALLBACK_MODELS = ["gemini-3.8-flash", "gemini-4-hydrogen"];
const FALLBACK_HTTP_STATUSES = new Set([429, 503]);

function buildModelChain(env: Env): string[] {
  const primary = (env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  const fallbacks = (
    env.GEMINI_FALLBACK_MODELS ?? DEFAULT_FALLBACK_MODELS.join(",")
  )
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  return Array.from(new Set([primary, ...fallbacks]));
}

function buildGenerationConfigForModel(modelName: string): Record<string, unknown> {
  const isGemini4 = modelName.startsWith("gemini-4-");

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: 2048,
  };
  if (isGemini4) {
    // Apenas modelos da linha Gemini 4 (ex: Hydrogen) usam thinkingLevel e ignoram temperature
    generationConfig.thinkingConfig = {
      thinkingLevel: "low",
    };
  } else {
    generationConfig.temperature = 0.2;
  }
  return generationConfig;
}

/**
 * Se precisar trocar de modelo no meio de um turno após uma ferramenta já ter rodado,
 * converte os turnos intermediários de functionCall/functionResponse em contexto textual
 * para não enviar `thoughtSignature` incompatível entre modelos diferentes nem reexecutar escrita.
 */
function adaptContentsForCrossModelSwitch(contents: GeminiContent[]): GeminiContent[] {
  return contents.map((item) => {
    const hasFnCall = item.parts.some((p) => p.functionCall !== undefined);
    const hasFnResp = item.parts.some((p) => p.functionResponse !== undefined);

    if (hasFnCall) {
      const summary = item.parts
        .filter((p) => p.functionCall !== undefined)
        .map(
          (p) =>
            `[Ferramenta acionada: ${p.functionCall!.name}(${JSON.stringify(
              p.functionCall!.args ?? {}
            )})]`
        )
        .join("\n");
      return { role: "model", parts: [{ text: summary }] };
    }

    if (hasFnResp) {
      const summary = item.parts
        .filter((p) => p.functionResponse !== undefined)
        .map(
          (p) =>
            `[Resultado real do banco para ${p.functionResponse!.name}]: ${JSON.stringify(
              p.functionResponse!.response
            )}`
        )
        .join("\n");
      return { role: "user", parts: [{ text: summary }] };
    }

    return item;
  });
}

function defaultSleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Processa uma mensagem recebida no WhatsApp consultando estado da IA,
 * histórico da conversa, catálogo e agenda via Gemini Flash Function Calling.
 */
export async function processIncomingWhatsAppTurn(
  opts: ProcessMessageOptions
): Promise<ProcessMessageResult> {
  const {
    env,
    repo,
    telefone,
    clienteNome,
    userText,
    unsupportedMedia = false,
    nowMs = Date.now(),
    fetchImpl = fetch,
    sleepMs = defaultSleepMs,
  } = opts;

  const nomeInicialValido = sanitizeRealClientName(clienteNome);
  const [config, conversa, agendamentosCliente] = await Promise.all([
    repo.getConfiguracoes(),
    repo.getOrCreateConversa(telefone, nomeInicialValido),
    repo.listAgendamentosAtivosPorTelefone(
      telefone,
      new Date(nowMs - 6 * 3600 * 1000).toISOString()
    ),
  ]);

  let nomeConhecido =
    sanitizeRealClientName(conversa.cliente_nome) || nomeInicialValido;
  if (nomeInicialValido && !sanitizeRealClientName(conversa.cliente_nome)) {
    await repo.updateClienteNomeConversa(telefone, nomeInicialValido);
    nomeConhecido = nomeInicialValido;
  }

  const historicoAnterior = [...conversa.historico];

  // Sempre registra a mensagem da cliente para a dona acompanhar no painel
  await repo.appendMensagemConversa(
    telefone,
    { role: "user", text: userText, ts: new Date(nowMs).toISOString() },
    nomeConhecido
  );

  // 1. Verifica se a IA está pausada (globalmente, na conversa ou no agendamento ativo da cliente)
  const agendamentoComIaPausada = agendamentosCliente.some((a) => !a.ia_ativa);
  if (!config.ia_ativa_global || !conversa.ia_ativa || agendamentoComIaPausada) {
    return {
      shouldReply: false,
      pausedReason: !config.ia_ativa_global
        ? "IA global pausada"
        : "IA pausada para esta cliente",
    };
  }

  // 2. Se enviou áudio/imagem/figurinha que não podemos transcrever/ver, transfere para a dona com simpatia
  if (unsupportedMedia) {
    await repo.setIaAtivaTelefone(
      telefone,
      false,
      "Cliente enviou áudio ou mídia no WhatsApp"
    );
    const reply = "Vou chamar a dona pra te ajudar nisso, tá?";
    await repo.appendMensagemConversa(telefone, {
      role: "assistant",
      text: reply,
      ts: new Date(nowMs).toISOString(),
    });
    return { shouldReply: true, replyText: reply };
  }

  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY não configurada nas variáveis de ambiente.");
  }

  const servicosAtivos = await repo.listServicos(true);
  const agendamentosFuturosIniciais = agendamentosCliente.filter(
    (a) => Date.parse(a.inicio) >= nowMs
  );
  const systemInstruction = buildSystemInstruction(
    config,
    servicosAtivos,
    nomeConhecido,
    agendamentosFuturosIniciais,
    nowMs
  );

  const toolCtx: ToolContext = {
    repo,
    config,
    telefone,
    clienteNome: nomeConhecido,
    userText,
    historicoAnterior,
    nowMs,
    bookingCommittedId: null,
    confirmedActionReply: null,
    lastBlockedGuidanceReply: null,
    postCommitError: null,
  };

  // Monta histórico recente para manter contexto (ex: resposta à confirmação de data)
  const contents: GeminiContent[] = [];
  for (const h of historicoAnterior.slice(-10)) {
    contents.push({
      role: h.role === "user" ? "user" : "model",
      parts: [{ text: h.text }],
    });
  }
  contents.push({
    role: "user",
    parts: [{ text: userText }],
  });

  const modelChain = buildModelChain(env);
  const primaryModel = modelChain[0];
  let activeModelIdx = 0;
  let modelThatProducedToolCalls: string | null = null;
  let lastModelUsed = primaryModel;

  let finalReply = "";
  const maxToolIterations = 5;

  try {
    for (let step = 0; step < maxToolIterations; step++) {
      let stepData: {
        candidates?: Array<{
          content?: { role?: string; parts?: GeminiPart[] };
        }>;
      } | null = null;
      let lastTransientError = "";

      for (let mIdx = activeModelIdx; mIdx < modelChain.length; mIdx++) {
        const candidateModel = modelChain[mIdx];
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${candidateModel}:generateContent`;
        const generationConfig = buildGenerationConfigForModel(candidateModel);

        const switchedAfterToolCall =
          modelThatProducedToolCalls !== null &&
          modelThatProducedToolCalls !== candidateModel;
        const effectiveContents = switchedAfterToolCall
          ? adaptContentsForCrossModelSwitch(contents)
          : contents;

        // No erro 503 faz 1 retry curto com jitter antes de cair para o próximo modelo; no 429 cai direto
        const maxAttemptsForModel = 2;
        let succeededOnThisModel = false;

        for (let attempt = 0; attempt < maxAttemptsForModel; attempt++) {
          const resp = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY,
            },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: systemInstruction }],
              },
              contents: effectiveContents,
              tools: switchedAfterToolCall ? undefined : GEMINI_TOOLS_DECLARATION,
              generationConfig,
            }),
          });

          if (resp.ok) {
            stepData = (await resp.json()) as {
              candidates?: Array<{
                content?: { role?: string; parts?: GeminiPart[] };
              }>;
            };
            activeModelIdx = mIdx;
            lastModelUsed = candidateModel;
            succeededOnThisModel = true;
            break;
          }

          const errText = await resp.text();

          // Regra dura: 400, 401, 403, 404 etc. são erros de configuração/requisição -> falha na hora sem fallback!
          if (!FALLBACK_HTTP_STATUSES.has(resp.status)) {
            throw new Error(
              `Erro na API Gemini [${candidateModel}] (${resp.status}): ${errText}`
            );
          }

          lastTransientError = `[${candidateModel} -> HTTP ${resp.status}] ${errText}`;
          console.warn(
            `[Gemini Retry/Fallback] modelo=${candidateModel} status=${resp.status} tentativa=${
              attempt + 1
            } telefone=${telefone}`
          );

          // Retry rápido apenas em 503 (sobrecarga momentânea); em 429 (cota/rate limit) já avança para o fallback
          if (resp.status === 503 && attempt === 0) {
            const delay = 900 + Math.floor(Math.random() * 350);
            await sleepMs(delay);
            continue;
          }

          break;
        }

        if (succeededOnThisModel) {
          break;
        }
      }

      if (!stepData) {
        throw new Error(
          `Todos os modelos Gemini estão temporariamente indisponíveis (503/429): ${lastTransientError}`
        );
      }

      const candidateParts = stepData.candidates?.[0]?.content?.parts ?? [];
      if (candidateParts.length === 0) {
        break;
      }

      const functionCalls = candidateParts.filter((p) => p.functionCall !== undefined);
      if (functionCalls.length === 0) {
        finalReply = candidateParts
          .filter((p) => !p.thought)
          .map((p) => p.text ?? "")
          .join("")
          .trim();
        break;
      }

      // Preserva os parts exatos retornados pelo modelo (incluindo thoughtSignature)
      modelThatProducedToolCalls = lastModelUsed;
      contents.push({
        role: "model",
        parts: candidateParts,
      });

      const responseParts: GeminiPart[] = [];
      for (const fcPart of functionCalls) {
        const fc = fcPart.functionCall!;
        const toolOutput = await executeAssistantTool(fc.name, fc.args ?? {}, toolCtx);
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: toolOutput,
          },
        });
      }

      contents.push({
        role: "user",
        parts: responseParts,
      });
    }
  } catch (err) {
    // Regra 3: Se o agendamento JÁ foi gravado neste turno e o Gemini falhou depois na geração da resposta,
    // nunca esconder a confirmação nem devolver erro genérico — usa a confirmação determinística e loga o erro.
    if (toolCtx.confirmedActionReply) {
      const msgErro = err instanceof Error ? err.message : String(err);
      toolCtx.postCommitError = msgErro;
      console.error(
        `[Gemini Post-Booking Error] Falha após gravar agendamento para ${telefone}; entregando confirmação garantida:`,
        err
      );
      finalReply = toolCtx.confirmedActionReply;
    } else {
      throw err;
    }
  }

  const usedFallback = lastModelUsed !== primaryModel;
  console.log(
    `[Gemini] respondido modelo=${lastModelUsed} primario=${primaryModel} fallback=${usedFallback} telefone=${telefone}`
  );

  if (!finalReply) {
    if (toolCtx.confirmedActionReply) {
      finalReply = toolCtx.confirmedActionReply;
    } else {
      // Fallback seguro: transfere para a dona em vez de inventar resposta
      await repo.setIaAtivaTelefone(
        telefone,
        false,
        "Assistente não conseguiu gerar resposta conclusiva"
      );
      finalReply = "Vou chamar a dona pra te ajudar nisso, tá?";
    }
  }

  // TRAVA FINAL CONTRA ALUCINAÇÃO: confere a resposta contra a tabela real `agendamentos` deste telefone
  const agendamentosReaisAgora = await repo.listAgendamentosAtivosPorTelefone(
    telefone,
    new Date(nowMs).toISOString()
  );
  finalReply = enforceDatabaseTruthOnReply({
    reply: finalReply,
    userText,
    agendamentosReais: agendamentosReaisAgora,
    bookingCommittedId: toolCtx.bookingCommittedId,
    lastBlockedGuidanceReply: toolCtx.lastBlockedGuidanceReply,
    clienteNome: toolCtx.clienteNome,
    telefone,
  });

  if (config.usar_emoji === "nao") {
    finalReply = stripEmojis(finalReply);
  }

  // Ordem obrigatória: agendamento já gravado -> salva histórico da conversa -> só depois retorna para envio
  await repo.appendMensagemConversa(
    telefone,
    {
      role: "assistant",
      text: finalReply,
      ts: new Date(nowMs).toISOString(),
      modelo: lastModelUsed,
      fallback: usedFallback,
    },
    toolCtx.clienteNome || undefined
  );

  return {
    shouldReply: true,
    replyText: finalReply,
    modelUsed: lastModelUsed,
    usedFallback,
    postCommitError: toolCtx.postCommitError ?? undefined,
  };
}
