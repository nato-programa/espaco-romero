import {
  addDaysYMD,
  buildUpcomingCalendarCheatSheet,
  computeAvailableSlotsForDate,
  findNearestAvailableSlots,
  formatCurrencyBRL,
  formatDuration,
  getDayBoundsIso,
  isExactSlotAvailable,
  isValidDateYMD,
  isValidTimeHM,
  normalizePhone,
  phoneMatchVariants,
  saoPauloLocalToMs,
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
  servico: Servico,
  slot: SlotDisponivel,
  clienteNome: string,
  usarEmoji: Configuracoes["usar_emoji"]
): string {
  const emoji = usarEmoji === "sim" ? " ✨" : "";
  return `Prontinho, ${clienteNome}! ${servico.nome} marcado para ${slot.dia_semana_curto}, ${slot.data_curta_br} às ${slot.horario} (${formatCurrencyBRL(servico.preco_centavos)})${emoji} Te mando um lembrete um dia antes.`;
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

function buildSystemInstruction(
  config: Configuracoes,
  servicosAtivos: Servico[],
  clienteNome: string,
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

  return `Você é "${config.nome_assistente}", assistente virtual de atendimento no WhatsApp do salão **Espaço Romero** (1 profissional).
Data e hora atual em São Paulo: ${nowParts.weekdayName}, ${nowParts.dateBR} às ${nowParts.time}.
Nome cadastrado da cliente: ${statusNomeCliente}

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
1. NUNCA invente preço, duração, serviço ou horário livre. Use apenas o catálogo acima e SEMPRE chame \`consultar_disponibilidade\` para checar horários na agenda antes de afirmar que um horário está livre.
2. Só agende se o serviço inteiro couber no horário (as ferramentas já validam isso).
3. SE A DATA FOR AMBÍGUA (exemplo: a cliente disse apenas "terça" ou "sexta" sem dizer o dia do mês como "dia 15"):
   - Primeiro consulte a disponibilidade na próxima ocorrência desse dia da semana (\`consultar_disponibilidade\`).
   - Se estiver livre, NÃO crie o agendamento ainda: confirme com a cliente qual data exata ela deseja (ex: "Tenho horário livre! Só pra confirmar: seria nesta próxima terça, dia 15/12, às 14h, para Alongamento (R$ 170,00)?").
   - Se já estiver ocupado nessa próxima data, avise que está ocupado e já ofereça os 2 horários livres mais próximos retornados pela ferramenta (ex: "Na próxima terça (15/12) às 14h já está ocupada, tenho às 16h ou quarta (16/12) às 14h. Qual você prefere?").
4. NOME OBRIGATÓRIO DA CLIENTE ANTES DE AGENDAR:
   - Antes de confirmar qualquer agendamento, você PRECISA saber o nome da cliente.
   - Se o nome ainda NÃO estiver cadastrado acima (e ela ainda não tiver dito o nome na conversa), verifique a disponibilidade normalmente, mas NÃO grave o agendamento ainda: pergunte o nome dela, por exemplo: "Pra eu confirmar seu horário, qual é o seu nome?"
   - Quando a cliente responder apenas o nome (ex: "Maria"), use esse nome em \`criar_agendamento\` e conclua a confirmação do horário que já estava sendo combinado, sem recomeçar a conversa.
   - Se o nome já estiver cadastrado acima, NUNCA pergunte o nome de novo. Use o nome salvo.
5. CONFIRMAÇÃO DUPLICADA (IDEMPOTÊNCIA):
   - Se \`consultar_disponibilidade\` ou \`criar_agendamento\` indicar \`ja_estava_agendado: true\` ou \`ja_agendado_para_esta_cliente: true\`, significa que o horário já pertence a ESTA MESMA cliente. NUNCA diga que está ocupado e NUNCA ofereça outros horários; responda: "Já está agendado! Seu [serviço] está marcado para [dia], [DD/MM] às [HH:MM], no nome de [nome da cliente]."
6. Se o horário pedido estiver ocupado por OUTRA pessoa, ofereça SEMPRE os 2 horários livres mais próximos retornados pela ferramenta.
7. Ao confirmar um agendamento criado com \`criar_agendamento\`, informe sempre: nome da cliente, serviço, data/dia, horário e preço, e avise que enviará um lembrete um dia antes.
8. Para remarcar ou cancelar, consulte primeiro \`consultar_meus_agendamentos\` e depois use \`remarcar_agendamento\` ou \`cancelar_agendamento\`.
9. Se você não souber responder algo (ex: dúvidas técnicas fora do catálogo, valores especiais, reclamações, envio de áudio/imagem que não dá para ver) OU se a cliente pedir para falar com a dona/atendente humana, chame \`transferir_para_humana\` e responda: "Vou chamar a dona pra te ajudar nisso, tá?"`;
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
          "Consulta os horários livres na agenda para um serviço em uma data YYYY-MM-DD. Se horario_desejado (HH:MM) for informado e estiver ocupado, retorna também os 2 horários livres mais próximos.",
        parameters: {
          type: "OBJECT",
          properties: {
            servico_id: {
              type: "INTEGER",
              description: "ID do serviço no catalogo_servicos.",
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
          required: ["servico_id", "data"],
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
          "Cria um agendamento confirmado na agenda somente após ter serviço, data exata confirmada, horário livre e o nome real da cliente.",
        parameters: {
          type: "OBJECT",
          properties: {
            servico_id: {
              type: "INTEGER",
              description: "ID do serviço escolhido.",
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
          required: ["servico_id", "data", "horario"],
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
  confirmedActionReply: string | null;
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
    const servicoId = Number(args.servico_id);
    const data = String(args.data ?? "").trim();
    const horarioDesejado = args.horario_desejado
      ? String(args.horario_desejado).trim()
      : undefined;

    const servico = await repo.getServicoById(servicoId);
    if (!servico || !servico.ativo) {
      return { erro: "Serviço não encontrado ou inativo." };
    }

    const { agendamentos, bloqueios } = await fetchAgendaWindow(repo, data, 15);
    const slotsDia = computeAvailableSlotsForDate({
      dateStr: data,
      duracaoMinutos: servico.duracao_minutos,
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
      const mesmoAgendamento = findExistingSameBooking(
        agendamentos,
        telefone,
        servico.id,
        data,
        horarioDesejado
      );

      if (mesmoAgendamento) {
        const msgJaAgendado = formatAlreadyBookedMessage(
          servico.nome,
          mesmoAgendamento.inicio,
          mesmoAgendamento.cliente_nome
        );
        return {
          ja_agendado_para_esta_cliente: true,
          horario_desejado_livre: false,
          agendamento_existente: {
            id: mesmoAgendamento.id,
            cliente_nome: mesmoAgendamento.cliente_nome,
            servico: servico.nome,
            preco: formatCurrencyBRL(servico.preco_centavos),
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
        duracaoMinutos: servico.duracao_minutos,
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
            duracaoMinutos: servico.duracao_minutos,
            config,
            agendamentos,
            bloqueios,
            nowMs,
            count: 2,
          });

      return {
        servico: {
          id: servico.id,
          nome: servico.nome,
          preco: formatCurrencyBRL(servico.preco_centavos),
          duracao_minutos: servico.duracao_minutos,
        },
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
        id: servico.id,
        nome: servico.nome,
        preco: formatCurrencyBRL(servico.preco_centavos),
        duracao_minutos: servico.duracao_minutos,
      },
      data,
      data_br: dataParts.dateBR,
      data_curta_br: dataParts.shortDateBR,
      dia_semana: dataParts.weekdayName,
      salao_abre_neste_dia: config.dias_funcionamento.includes(dataParts.weekday),
      data_ambigua_exige_confirmar_qual_semana: dataAmbiguaNaoConfirmada,
      horarios_livres_no_dia: slotsDia.map((s) => s.horario),
    };
  }

  if (name === "consultar_meus_agendamentos") {
    const lista = await repo.listAgendamentosAtivosPorTelefone(
      telefone,
      new Date(nowMs).toISOString()
    );
    return {
      agendamentos: lista.map((a) => {
        const p = toSaoPauloParts(a.inicio);
        const pFim = toSaoPauloParts(a.fim);
        return {
          id: a.id,
          servico_id: a.servico_id,
          servico_nome: a.servico_nome,
          preco: a.preco_centavos !== undefined ? formatCurrencyBRL(a.preco_centavos) : undefined,
          data: p.date,
          data_br: p.dateBR,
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
    const servicoId = Number(args.servico_id);
    const data = String(args.data ?? "").trim();
    const horario = String(args.horario ?? "").trim();

    const servico = await repo.getServicoById(servicoId);
    if (!servico || !servico.ativo) {
      return { sucesso: false, erro: "Serviço não encontrado ou inativo." };
    }

    const { agendamentos, bloqueios } = await fetchAgendaWindow(repo, data, 15);

    // 1. IDEMPOTÊNCIA: verifica primeiro se já existe agendamento ativo para o MESMO telefone + serviço + data e hora
    const existenteMesmoTelefone = findExistingSameBooking(
      agendamentos,
      telefone,
      servico.id,
      data,
      horario
    );
    if (existenteMesmoTelefone) {
      const pIni = toSaoPauloParts(existenteMesmoTelefone.inicio);
      const pFim = toSaoPauloParts(existenteMesmoTelefone.fim);
      const msgIdempotente = formatAlreadyBookedMessage(
        servico.nome,
        existenteMesmoTelefone.inicio,
        existenteMesmoTelefone.cliente_nome
      );
      ctx.confirmedActionReply = msgIdempotente;
      if (sanitizeRealClientName(existenteMesmoTelefone.cliente_nome)) {
        await repo.updateClienteNomeConversa(
          telefone,
          existenteMesmoTelefone.cliente_nome
        );
        ctx.clienteNome = existenteMesmoTelefone.cliente_nome;
      }
      return {
        sucesso: true,
        ja_estava_agendado: true,
        agendamento: {
          id: existenteMesmoTelefone.id,
          cliente_nome: existenteMesmoTelefone.cliente_nome,
          servico: servico.nome,
          preco: formatCurrencyBRL(servico.preco_centavos),
          duracao_minutos: servico.duracao_minutos,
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

    const check = isExactSlotAvailable({
      dateStr: data,
      timeStr: horario,
      duracaoMinutos: servico.duracao_minutos,
      config,
      agendamentos,
      bloqueios,
      nowMs,
    });

    // 2. Trava dura: se a data veio de um dia da semana ambíguo ("terça") ainda não confirmado, bloqueia criação prematura
    if (hasUnconfirmedAmbiguousWeekday(userText, historicoAnterior, data)) {
      const p = toSaoPauloParts(saoPauloLocalToMs(data, "12:00"));
      const proximos2 = check.available
        ? []
        : findNearestAvailableSlots({
            requestedDate: data,
            requestedTime: horario,
            duracaoMinutos: servico.duracao_minutos,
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

    // 3. Se estiver ocupado por OUTRO telefone / bloqueio / fora de horário, oferece os 2 mais próximos
    if (!check.available || !check.slot) {
      const proximos2 = findNearestAvailableSlots({
        requestedDate: data,
        requestedTime: horario,
        duracaoMinutos: servico.duracao_minutos,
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

    // 4. REGRA OBRIGATÓRIA: exigir nome real da cliente antes de gravar qualquer agendamento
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

    if (!nomeFinal) {
      return {
        sucesso: false,
        requer_nome_cliente: true,
        horario_disponivel: true,
        servico: servico.nome,
        preco: formatCurrencyBRL(servico.preco_centavos),
        data: check.slot.data,
        data_br: check.slot.data_br,
        data_curta_br: check.slot.data_curta_br,
        dia_semana: check.slot.dia_semana,
        horario: check.slot.horario,
        pergunta_sugerida: "Pra eu confirmar seu horário, qual é o seu nome?",
        instrucao:
          "O horário está livre, mas o nome da cliente ainda não é conhecido. NÃO grave nem confirme o agendamento ainda: pergunte o nome dela (ex: 'Pra eu confirmar seu horário, qual é o seu nome?').",
      };
    }

    try {
      // Salva o nome em conversas_whatsapp.cliente_nome e grava o agendamento em agendamentos.cliente_nome
      await repo.updateClienteNomeConversa(telefone, nomeFinal);
      ctx.clienteNome = nomeFinal;

      const criado = await repo.createAgendamento({
        cliente_nome: nomeFinal,
        cliente_telefone: telefone,
        servico_id: servico.id,
        inicio: check.slot.inicio_iso,
        fim: check.slot.fim_iso,
        status: "confirmado",
        origem: "whatsapp",
        ia_ativa: true,
      });

      ctx.confirmedActionReply = formatNewBookingMessage(
        servico,
        check.slot,
        nomeFinal,
        config.usar_emoji
      );

      return {
        sucesso: true,
        agendamento: {
          id: criado.id,
          cliente_nome: nomeFinal,
          servico: servico.nome,
          preco: formatCurrencyBRL(servico.preco_centavos),
          duracao_minutos: servico.duracao_minutos,
          data: check.slot.data,
          data_br: check.slot.data_br,
          data_curta_br: check.slot.data_curta_br,
          dia_semana: check.slot.dia_semana,
          dia_semana_curto: check.slot.dia_semana_curto,
          horario: check.slot.horario,
          horario_fim: check.slot.horario_fim,
        },
        mensagem_confirmacao: ctx.confirmedActionReply,
      };
    } catch (err) {
      if (err instanceof SlotConflictError) {
        // Reconsulta em caso de corrida simultânea: se quem gravou foi este mesmo telefone, responde idempotente
        const { agendamentos: agsRecentes } = await fetchAgendaWindow(repo, data, 2);
        const mesmoAposCorrida = findExistingSameBooking(
          agsRecentes,
          telefone,
          servico.id,
          data,
          horario
        );
        if (mesmoAposCorrida) {
          const msgIdemp = formatAlreadyBookedMessage(
            servico.nome,
            mesmoAposCorrida.inicio,
            mesmoAposCorrida.cliente_nome
          );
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
          duracaoMinutos: servico.duracao_minutos,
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

    const { agendamentos, bloqueios } = await fetchAgendaWindow(repo, novaData, 15);
    const check = isExactSlotAvailable({
      dateStr: novaData,
      timeStr: novoHorario,
      duracaoMinutos: servico.duracao_minutos,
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
        duracaoMinutos: servico.duracao_minutos,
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

const DEFAULT_FALLBACK_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
const FALLBACK_HTTP_STATUSES = new Set([429, 503]);

function buildModelChain(env: Env): string[] {
  const primary = (env.GEMINI_MODEL || "gemini-4-hydrogen").trim();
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
  const supportsThinkingLevel = isGemini4 || modelName.startsWith("gemini-3");

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: 2048,
  };
  if (!isGemini4) {
    generationConfig.temperature = 0.2;
  }
  if (supportsThinkingLevel) {
    generationConfig.thinkingConfig = {
      thinkingLevel: "low",
    };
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
  const systemInstruction = buildSystemInstruction(
    config,
    servicosAtivos,
    nomeConhecido,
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
    confirmedActionReply: null,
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
