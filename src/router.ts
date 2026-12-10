import { processIncomingWhatsAppTurn } from "./assistant.ts";
import {
  addDaysYMD,
  computeAvailableSlotsForDate,
  formatCurrencyBRL,
  formatDuration,
  getDayBoundsIso,
  isExactSlotAvailable,
  isValidDateYMD,
  isValidTimeHM,
  normalizePhone,
  phoneMatchVariants,
  saoPauloLocalToIso,
  saoPauloLocalToMs,
  toSaoPauloParts,
} from "./scheduling.ts";
import {
  Env,
  Repository,
  SlotConflictError,
  StatusAgendamento,
  UsarEmoji,
} from "./types.ts";
import {
  extractIncomingWhatsAppMessages,
  sendWhatsAppReminder,
  sendWhatsAppTextMessage,
  verifyMetaWebhookChallenge,
  verifyMetaWebhookSignature,
} from "./whatsapp.ts";

export interface RouterDependencies {
  env: Env;
  repo: Repository;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function checkAdminAuth(req: Request, env: Env): Response | null {
  const expected = env.ADMIN_PASSWORD;
  if (!expected) {
    return jsonResponse(
      { erro: "ADMIN_PASSWORD não configurada nas variáveis de ambiente do servidor." },
      500
    );
  }

  const headerPwd =
    req.headers.get("X-Admin-Password") ??
    (req.headers.get("Authorization")?.startsWith("Bearer ")
      ? req.headers.get("Authorization")!.slice(7)
      : "");

  if (!headerPwd || !constantTimeEquals(headerPwd, expected)) {
    return jsonResponse({ erro: "Senha de administradora inválida." }, 401);
  }

  return null;
}

function checkCronOrAdminAuth(req: Request, env: Env): Response | null {
  const bearer = req.headers.get("Authorization")?.startsWith("Bearer ")
    ? req.headers.get("Authorization")!.slice(7)
    : "";
  const adminHeader = req.headers.get("X-Admin-Password") ?? "";

  if (env.CRON_SECRET && bearer && constantTimeEquals(bearer, env.CRON_SECRET)) {
    return null;
  }
  if (env.ADMIN_PASSWORD) {
    if (
      (adminHeader && constantTimeEquals(adminHeader, env.ADMIN_PASSWORD)) ||
      (bearer && constantTimeEquals(bearer, env.ADMIN_PASSWORD))
    ) {
      return null;
    }
  }

  return jsonResponse({ erro: "Não autorizado para disparar lembretes." }, 401);
}

function getMondayOfWeekYMD(dateStr: string): string {
  const parts = toSaoPauloParts(saoPauloLocalToMs(dateStr, "12:00"));
  // Segunda = início da semana (domingo=0 recua 6 dias)
  const diffToMonday = parts.weekday === 0 ? -6 : 1 - parts.weekday;
  return addDaysYMD(dateStr, diffToMonday);
}

export async function handleApiRequest(
  req: Request,
  deps: RouterDependencies
): Promise<Response> {
  const { env, repo, fetchImpl = fetch } = deps;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method.toUpperCase();

  try {
    // ========================================================================
    // 1. ROTAS PÚBLICAS (Página de Agendamento do Espaço Romero)
    // ========================================================================

    if (path === "/api/public/config" && method === "GET") {
      const [servicos, config] = await Promise.all([
        repo.listServicos(true),
        repo.getConfiguracoes(),
      ]);

      return jsonResponse({
        salao: "Espaço Romero",
        hoje: toSaoPauloParts(nowMs).date,
        funcionamento: {
          horario_inicio: config.horario_inicio,
          horario_fim: config.horario_fim,
          dias_funcionamento: config.dias_funcionamento,
        },
        servicos: servicos.map((s) => ({
          id: s.id,
          nome: s.nome,
          preco_centavos: s.preco_centavos,
          preco_formatado: formatCurrencyBRL(s.preco_centavos),
          duracao_minutos: s.duracao_minutos,
          duracao_formatada: formatDuration(s.duracao_minutos),
        })),
      });
    }

    if (path === "/api/public/slots" && method === "GET") {
      const servicoId = Number(url.searchParams.get("servico_id"));
      const data = String(url.searchParams.get("data") ?? "").trim();

      if (!servicoId || !isValidDateYMD(data)) {
        return jsonResponse(
          { erro: "Informe servico_id e data válida (YYYY-MM-DD)." },
          400
        );
      }

      const [servico, config] = await Promise.all([
        repo.getServicoById(servicoId),
        repo.getConfiguracoes(),
      ]);

      if (!servico || !servico.ativo) {
        return jsonResponse({ erro: "Serviço não encontrado." }, 404);
      }

      const bounds = getDayBoundsIso(data);
      const [agendamentos, bloqueios] = await Promise.all([
        repo.listAgendamentosRange(bounds.startIso, bounds.endIso),
        repo.listBloqueiosRange(bounds.startIso, bounds.endIso),
      ]);

      const slots = computeAvailableSlotsForDate({
        dateStr: data,
        duracaoMinutos: servico.duracao_minutos,
        config,
        agendamentos,
        bloqueios,
        nowMs,
      });

      return jsonResponse({
        servico: {
          id: servico.id,
          nome: servico.nome,
          preco_centavos: servico.preco_centavos,
          preco_formatado: formatCurrencyBRL(servico.preco_centavos),
          duracao_minutos: servico.duracao_minutos,
          duracao_formatada: formatDuration(servico.duracao_minutos),
        },
        data,
        slots,
      });
    }

    if (path === "/api/public/agendamentos" && method === "POST") {
      const body = (await req.json()) as Record<string, unknown>;
      const servicoId = Number(body.servico_id);
      const data = String(body.data ?? "").trim();
      const horario = String(body.horario ?? "").trim();
      const clienteNome = String(body.cliente_nome ?? "").trim();
      const clienteTelefone = normalizePhone(String(body.cliente_telefone ?? ""));

      if (!servicoId || !isValidDateYMD(data) || !isValidTimeHM(horario)) {
        return jsonResponse({ erro: "Serviço, data ou horário inválidos." }, 400);
      }
      if (clienteNome.length < 2) {
        return jsonResponse({ erro: "Informe seu nome para confirmar." }, 400);
      }
      if (clienteTelefone.length < 12) {
        return jsonResponse(
          { erro: "Informe um número de WhatsApp válido com DDD." },
          400
        );
      }

      const [servico, config] = await Promise.all([
        repo.getServicoById(servicoId),
        repo.getConfiguracoes(),
      ]);
      if (!servico || !servico.ativo) {
        return jsonResponse({ erro: "Serviço indisponível." }, 404);
      }

      const bounds = getDayBoundsIso(data);
      const [agendamentos, bloqueios] = await Promise.all([
        repo.listAgendamentosRange(bounds.startIso, bounds.endIso),
        repo.listBloqueiosRange(bounds.startIso, bounds.endIso),
      ]);

      // Idempotência: se já existe agendamento confirmado para o mesmo telefone + serviço + data e hora, devolve a confirmação existente
      const targetStartMs = saoPauloLocalToMs(data, horario);
      const variants = new Set(phoneMatchVariants(clienteTelefone));
      const existenteMesmaCliente = agendamentos.find(
        (a) =>
          a.status === "confirmado" &&
          a.servico_id === servico.id &&
          Date.parse(a.inicio) === targetStartMs &&
          variants.has(normalizePhone(a.cliente_telefone))
      );
      if (existenteMesmaCliente) {
        const pIni = toSaoPauloParts(existenteMesmaCliente.inicio);
        const pFim = toSaoPauloParts(existenteMesmaCliente.fim);
        return jsonResponse(
          {
            ja_estava_agendado: true,
            confirmacao: {
              id: existenteMesmaCliente.id,
              cliente_nome: existenteMesmaCliente.cliente_nome,
              servico_nome: servico.nome,
              preco_centavos: servico.preco_centavos,
              preco_formatado: formatCurrencyBRL(servico.preco_centavos),
              duracao_minutos: servico.duracao_minutos,
              duracao_formatada: formatDuration(servico.duracao_minutos),
              data: pIni.date,
              data_br: pIni.dateBR,
              dia_semana: pIni.weekdayName,
              horario: pIni.time,
              horario_fim: pFim.time,
            },
          },
          200
        );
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

      if (!check.available || !check.slot) {
        return jsonResponse(
          {
            erro:
              check.reason ||
              "Esse horário acabou de ser ocupado. Escolha outro horário livre.",
          },
          409
        );
      }

      try {
        await repo.updateClienteNomeConversa(clienteTelefone, clienteNome);
        const criado = await repo.createAgendamento({
          cliente_nome: clienteNome,
          cliente_telefone: clienteTelefone,
          servico_id: servico.id,
          inicio: check.slot.inicio_iso,
          fim: check.slot.fim_iso,
          status: "confirmado",
          origem: "site",
          ia_ativa: true,
        });

        return jsonResponse(
          {
            confirmacao: {
              id: criado.id,
              cliente_nome: criado.cliente_nome,
              servico_nome: servico.nome,
              preco_centavos: servico.preco_centavos,
              preco_formatado: formatCurrencyBRL(servico.preco_centavos),
              duracao_minutos: servico.duracao_minutos,
              duracao_formatada: formatDuration(servico.duracao_minutos),
              data: check.slot.data,
              data_br: check.slot.data_br,
              dia_semana: check.slot.dia_semana,
              horario: check.slot.horario,
              horario_fim: check.slot.horario_fim,
            },
          },
          201
        );
      } catch (err) {
        if (err instanceof SlotConflictError) {
          return jsonResponse({ erro: err.message }, 409);
        }
        throw err;
      }
    }

    // ========================================================================
    // 2. WEBHOOK OFICIAL DO WHATSAPP (Meta Cloud API)
    // ========================================================================

    if (path === "/api/whatsapp/webhook" && method === "GET") {
      return verifyMetaWebhookChallenge(url, env.WHATSAPP_VERIFY_TOKEN);
    }

    if (path === "/api/whatsapp/webhook" && method === "POST") {
      const rawBody = await req.text();
      const signature = req.headers.get("X-Hub-Signature-256");
      const validSig = await verifyMetaWebhookSignature(
        rawBody,
        signature,
        env.WHATSAPP_APP_SECRET
      );

      if (!validSig) {
        return jsonResponse({ erro: "Assinatura do webhook inválida." }, 401);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return jsonResponse({ erro: "JSON inválido." }, 400);
      }

      const incomingMessages = extractIncomingWhatsAppMessages(payload);
      const processedResults: Array<Record<string, unknown>> = [];

      for (const msg of incomingMessages) {
        const isFirstTime = await repo.tryRegisterWebhookMessage(msg.messageId);
        if (!isFirstTime) {
          processedResults.push({ messageId: msg.messageId, duplicate: true });
          continue;
        }

        // Não usa msg.contactName automático da Meta como nome confirmado da cliente:
        // o nome deve vir de conversas_whatsapp.cliente_nome já registrado ou ser perguntado à cliente.
        const turn = await processIncomingWhatsAppTurn({
          env,
          repo,
          telefone: msg.from,
          clienteNome: "",
          userText: msg.text,
          unsupportedMedia: msg.unsupportedMedia,
          nowMs,
          fetchImpl,
        });

        let whatsappSent = false;
        let deliveryError: string | null = null;

        if (turn.shouldReply && turn.replyText) {
          try {
            const sendRes = await sendWhatsAppTextMessage(
              env,
              msg.from,
              turn.replyText,
              fetchImpl
            );
            whatsappSent = sendRes.ok;
            if (!sendRes.ok) {
              deliveryError = `Meta HTTP ${sendRes.status}: ${JSON.stringify(
                sendRes.responseBody
              )}`;
              console.error(
                `[WhatsApp Send Error] Falha ao entregar resposta para ${msg.from}: ${deliveryError}`
              );
            }
          } catch (sendErr) {
            deliveryError =
              sendErr instanceof Error ? sendErr.message : String(sendErr);
            console.error(
              `[WhatsApp Send Error] Exceção ao enviar resposta para ${msg.from}:`,
              sendErr
            );
          }
        }

        processedResults.push({
          messageId: msg.messageId,
          replied: turn.shouldReply,
          replyText: turn.replyText ?? null,
          whatsappSent,
          deliveryError,
          postCommitError: turn.postCommitError ?? null,
          pausedReason: turn.pausedReason ?? null,
          modelUsed: turn.modelUsed ?? null,
          usedFallback: turn.usedFallback ?? false,
        });
      }

      return jsonResponse({ received: true, processed: processedResults }, 200);
    }

    // ========================================================================
    // 3. DISPARO DE LEMBRETES (1 DIA ANTES - TEMPLATE DE UTILIDADE)
    // ========================================================================

    if (path === "/api/cron/lembretes" && method === "POST") {
      const authErr = checkCronOrAdminAuth(req, env);
      if (authErr) return authErr;

      const todayStr = toSaoPauloParts(nowMs).date;
      const tomorrowStr = addDaysYMD(todayStr, 1);
      const bounds = getDayBoundsIso(tomorrowStr);

      const pendentes = await repo.listAgendamentosParaLembrete(
        bounds.startIso,
        bounds.endIso
      );

      let enviados = 0;
      const falhas: Array<{ id: number; status: number }> = [];

      for (const ag of pendentes) {
        const res = await sendWhatsAppReminder(env, ag, fetchImpl);
        if (res.ok) {
          await repo.marcarLembreteEnviado(ag.id, new Date(nowMs).toISOString());
          enviados++;
        } else {
          falhas.push({ id: ag.id, status: res.status });
        }
      }

      return jsonResponse({
        data_alvo: tomorrowStr,
        total_pendentes: pendentes.length,
        enviados,
        falhas,
      });
    }

    // ========================================================================
    // 4. PAINEL DA ADMINISTRADORA (/api/admin/*)
    // ========================================================================

    if (path === "/api/admin/login" && method === "POST") {
      const body = (await req.json()) as { senha?: string };
      if (!env.ADMIN_PASSWORD) {
        return jsonResponse(
          { erro: "Configure ADMIN_PASSWORD nas variáveis de ambiente." },
          500
        );
      }
      if (!body.senha || !constantTimeEquals(body.senha, env.ADMIN_PASSWORD)) {
        return jsonResponse({ erro: "Senha incorreta." }, 401);
      }
      return jsonResponse({ ok: true });
    }

    if (path.startsWith("/api/admin/")) {
      const authErr = checkAdminAuth(req, env);
      if (authErr) return authErr;

      // 4.1 Agenda do dia e da semana
      if (path === "/api/admin/agenda" && method === "GET") {
        const hoje = toSaoPauloParts(nowMs).date;
        const dataRef = url.searchParams.get("data") || hoje;
        const modo = url.searchParams.get("modo") === "semana" ? "semana" : "dia";

        if (!isValidDateYMD(dataRef)) {
          return jsonResponse({ erro: "Data inválida." }, 400);
        }

        const dataInicio =
          modo === "semana" ? getMondayOfWeekYMD(dataRef) : dataRef;
        const diasCount = modo === "semana" ? 7 : 1;
        const dataFimExclusiva = addDaysYMD(dataInicio, diasCount);

        const startBounds = getDayBoundsIso(dataInicio);
        const endBounds = getDayBoundsIso(dataFimExclusiva);

        const [agendamentos, bloqueios, config, servicos, conversas] =
          await Promise.all([
            repo.listAgendamentosRange(startBounds.startIso, endBounds.endIso),
            repo.listBloqueiosRange(startBounds.startIso, endBounds.endIso),
            repo.getConfiguracoes(),
            repo.listServicos(false),
            repo.listConversasRecentes(40),
          ]);

        return jsonResponse({
          modo,
          data_referencia: dataRef,
          data_inicio: dataInicio,
          data_fim: addDaysYMD(dataInicio, diasCount - 1),
          configuracoes: config,
          servicos,
          agendamentos: agendamentos.map((a) => {
            const pIni = toSaoPauloParts(a.inicio);
            const pFim = toSaoPauloParts(a.fim);
            return {
              ...a,
              data: pIni.date,
              data_br: pIni.dateBR,
              dia_semana: pIni.weekdayName,
              horario: pIni.time,
              horario_fim: pFim.time,
              preco_formatado:
                a.preco_centavos !== undefined
                  ? formatCurrencyBRL(a.preco_centavos)
                  : "",
            };
          }),
          bloqueios: bloqueios.map((b) => {
            const pIni = toSaoPauloParts(b.inicio);
            const pFim = toSaoPauloParts(b.fim);
            return {
              ...b,
              data_inicio: pIni.date,
              data_inicio_br: pIni.dateBR,
              hora_inicio: pIni.time,
              data_fim: pFim.date,
              data_fim_br: pFim.dateBR,
              hora_fim: pFim.time,
            };
          }),
          conversas_pausadas: conversas.filter((c) => !c.ia_ativa),
        });
      }

      // 4.2 Criar agendamento manual pelo painel
      if (path === "/api/admin/agendamentos" && method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        const clienteNome = String(body.cliente_nome ?? "").trim();
        const clienteTelefone = normalizePhone(String(body.cliente_telefone ?? ""));
        const servicoId = Number(body.servico_id);
        const data = String(body.data ?? "").trim();
        const horario = String(body.horario ?? "").trim();

        if (!clienteNome || !servicoId || !isValidDateYMD(data) || !isValidTimeHM(horario)) {
          return jsonResponse({ erro: "Preencha cliente, serviço, data e horário." }, 400);
        }

        const servico = await repo.getServicoById(servicoId);
        if (!servico) return jsonResponse({ erro: "Serviço não encontrado." }, 404);

        const startMs = saoPauloLocalToMs(data, horario);
        const endMs = startMs + servico.duracao_minutos * 60 * 1000;
        const inicioIso = new Date(startMs).toISOString();
        const fimIso = new Date(endMs).toISOString();

        // Verifica bloqueios no intervalo
        const bloqueiosConflito = await repo.listBloqueiosRange(inicioIso, fimIso);
        if (bloqueiosConflito.length > 0) {
          return jsonResponse(
            {
              erro: `Horário conflita com bloqueio (${bloqueiosConflito[0].motivo}).`,
            },
            409
          );
        }

        try {
          const criado = await repo.createAgendamento({
            cliente_nome: clienteNome,
            cliente_telefone: clienteTelefone || "00000000000",
            servico_id: servico.id,
            inicio: inicioIso,
            fim: fimIso,
            status: "confirmado",
            origem: "site",
            ia_ativa: true,
          });
          return jsonResponse({ agendamento: criado }, 201);
        } catch (err) {
          if (err instanceof SlotConflictError) {
            return jsonResponse({ erro: err.message }, 409);
          }
          throw err;
        }
      }

      // 4.3 Editar / Confirmar / Cancelar / Concluir / Pausar IA de agendamento
      const agMatch = path.match(/^\/api\/admin\/agendamentos\/(\d+)$/);
      if (agMatch && method === "PATCH") {
        const id = Number(agMatch[1]);
        const atual = await repo.getAgendamentoById(id);
        if (!atual) return jsonResponse({ erro: "Agendamento não encontrado." }, 404);

        const body = (await req.json()) as Record<string, unknown>;
        const novoServicoId =
          body.servico_id !== undefined ? Number(body.servico_id) : atual.servico_id;
        const servico = await repo.getServicoById(novoServicoId);
        if (!servico) return jsonResponse({ erro: "Serviço inválido." }, 400);

        const partsAtuais = toSaoPauloParts(atual.inicio);
        const novaData =
          body.data !== undefined ? String(body.data).trim() : partsAtuais.date;
        const novoHorario =
          body.horario !== undefined ? String(body.horario).trim() : partsAtuais.time;

        if (!isValidDateYMD(novaData) || !isValidTimeHM(novoHorario)) {
          return jsonResponse({ erro: "Data ou horário inválidos." }, 400);
        }

        let novoInicioIso = atual.inicio;
        let novoFimIso = atual.fim;

        if (
          body.data !== undefined ||
          body.horario !== undefined ||
          body.servico_id !== undefined
        ) {
          const startMs = saoPauloLocalToMs(novaData, novoHorario);
          const endMs = startMs + servico.duracao_minutos * 60 * 1000;
          novoInicioIso = new Date(startMs).toISOString();
          novoFimIso = new Date(endMs).toISOString();
        }

        const novoStatus = (body.status ?? atual.status) as StatusAgendamento;
        if (!["confirmado", "cancelado", "concluido"].includes(novoStatus)) {
          return jsonResponse({ erro: "Status inválido." }, 400);
        }

        if (
          novoStatus === "confirmado" &&
          (novoInicioIso !== atual.inicio ||
            novoFimIso !== atual.fim ||
            atual.status !== "confirmado")
        ) {
          const bloqueiosConflito = await repo.listBloqueiosRange(
            novoInicioIso,
            novoFimIso
          );
          if (bloqueiosConflito.length > 0) {
            return jsonResponse(
              {
                erro: `Conflito com bloqueio na agenda: ${bloqueiosConflito[0].motivo}.`,
              },
              409
            );
          }
        }

        try {
          const atualizado = await repo.updateAgendamento(id, {
            cliente_nome:
              body.cliente_nome !== undefined
                ? String(body.cliente_nome)
                : undefined,
            cliente_telefone:
              body.cliente_telefone !== undefined
                ? String(body.cliente_telefone)
                : undefined,
            servico_id: novoServicoId,
            inicio: novoInicioIso,
            fim: novoFimIso,
            status: novoStatus,
            ia_ativa:
              body.ia_ativa !== undefined ? Boolean(body.ia_ativa) : undefined,
          });
          return jsonResponse({ agendamento: atualizado });
        } catch (err) {
          if (err instanceof SlotConflictError) {
            return jsonResponse({ erro: err.message }, 409);
          }
          throw err;
        }
      }

      // 4.4 Bloqueios (listar, criar, excluir)
      if (path === "/api/admin/bloqueios" && method === "GET") {
        const hoje = toSaoPauloParts(nowMs).date;
        const inicio = getDayBoundsIso(addDaysYMD(hoje, -7)).startIso;
        const fim = getDayBoundsIso(addDaysYMD(hoje, 90)).endIso;
        const lista = await repo.listBloqueiosRange(inicio, fim);
        return jsonResponse({
          bloqueios: lista.map((b) => {
            const pIni = toSaoPauloParts(b.inicio);
            const pFim = toSaoPauloParts(b.fim);
            return {
              ...b,
              data_inicio: pIni.date,
              data_inicio_br: pIni.dateBR,
              hora_inicio: pIni.time,
              data_fim: pFim.date,
              data_fim_br: pFim.dateBR,
              hora_fim: pFim.time,
            };
          }),
        });
      }

      if (path === "/api/admin/bloqueios" && method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        const dataInicio = String(body.data_inicio ?? body.data ?? "").trim();
        const dataFim = String(body.data_fim ?? dataInicio).trim();
        const diaInteiro = Boolean(body.dia_inteiro);
        const horaInicio = diaInteiro
          ? "00:00"
          : String(body.hora_inicio ?? "").trim();
        const horaFim = diaInteiro ? "23:59" : String(body.hora_fim ?? "").trim();
        const motivo = String(body.motivo ?? "compromisso").trim();

        if (
          !isValidDateYMD(dataInicio) ||
          !isValidDateYMD(dataFim) ||
          !isValidTimeHM(horaInicio) ||
          !isValidTimeHM(horaFim)
        ) {
          return jsonResponse({ erro: "Datas ou horários de bloqueio inválidos." }, 400);
        }

        const inicioIso = saoPauloLocalToIso(dataInicio, horaInicio);
        const fimIso = saoPauloLocalToIso(dataFim, horaFim);

        if (Date.parse(fimIso) <= Date.parse(inicioIso)) {
          return jsonResponse(
            { erro: "O término do bloqueio deve ser posterior ao início." },
            400
          );
        }

        const criado = await repo.createBloqueio({
          inicio: inicioIso,
          fim: fimIso,
          motivo: motivo || "compromisso",
        });

        return jsonResponse({ bloqueio: criado }, 201);
      }

      const blMatch = path.match(/^\/api\/admin\/bloqueios\/(\d+)$/);
      if (blMatch && method === "DELETE") {
        const ok = await repo.deleteBloqueio(Number(blMatch[1]));
        return jsonResponse({ removido: ok });
      }

      // 4.5 Serviços (listar, criar, editar nome/preço/duração/ativo)
      if (path === "/api/admin/servicos" && method === "GET") {
        const servicos = await repo.listServicos(false);
        return jsonResponse({ servicos });
      }

      if (path === "/api/admin/servicos" && method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        const nome = String(body.nome ?? "").trim();
        const precoCentavos = Math.round(Number(body.preco_centavos));
        const duracaoMinutos = Math.round(Number(body.duracao_minutos));

        if (!nome || Number.isNaN(precoCentavos) || precoCentavos < 0 || duracaoMinutos <= 0) {
          return jsonResponse(
            { erro: "Informe nome, preço válido e duração maior que zero." },
            400
          );
        }

        const criado = await repo.createServico({
          nome,
          preco_centavos: precoCentavos,
          duracao_minutos: duracaoMinutos,
          ativo: body.ativo !== undefined ? Boolean(body.ativo) : true,
          confirmar_duracao: false,
        });
        return jsonResponse({ servico: criado }, 201);
      }

      const srvMatch = path.match(/^\/api\/admin\/servicos\/(\d+)$/);
      if (srvMatch && method === "PATCH") {
        const id = Number(srvMatch[1]);
        const body = (await req.json()) as Record<string, unknown>;
        const patch: Record<string, unknown> = {};

        if (body.nome !== undefined) patch.nome = String(body.nome).trim();
        if (body.preco_centavos !== undefined) {
          const p = Math.round(Number(body.preco_centavos));
          if (Number.isNaN(p) || p < 0) {
            return jsonResponse({ erro: "Preço inválido." }, 400);
          }
          patch.preco_centavos = p;
        }
        if (body.duracao_minutos !== undefined) {
          const d = Math.round(Number(body.duracao_minutos));
          if (Number.isNaN(d) || d <= 0) {
            return jsonResponse({ erro: "Duração inválida." }, 400);
          }
          patch.duracao_minutos = d;
        }
        if (body.ativo !== undefined) patch.ativo = Boolean(body.ativo);
        if (body.confirmar_duracao !== undefined) {
          patch.confirmar_duracao = Boolean(body.confirmar_duracao);
        }

        const atualizado = await repo.updateServico(id, patch);
        if (!atualizado) return jsonResponse({ erro: "Serviço não encontrado." }, 404);
        return jsonResponse({ servico: atualizado });
      }

      // 4.6 Configurações (horário de funcionamento, almoço, personalidade e pausa global da IA)
      if (path === "/api/admin/configuracoes" && method === "GET") {
        const config = await repo.getConfiguracoes();
        return jsonResponse({ configuracoes: config });
      }

      if (path === "/api/admin/configuracoes" && method === "PATCH") {
        const body = (await req.json()) as Record<string, unknown>;
        const patch: Record<string, unknown> = {};

        if (body.horario_inicio !== undefined) {
          const v = String(body.horario_inicio);
          if (!isValidTimeHM(v)) return jsonResponse({ erro: "Horário inicial inválido." }, 400);
          patch.horario_inicio = v;
        }
        if (body.horario_fim !== undefined) {
          const v = String(body.horario_fim);
          if (!isValidTimeHM(v)) return jsonResponse({ erro: "Horário final inválido." }, 400);
          patch.horario_fim = v;
        }
        if (Array.isArray(body.dias_funcionamento)) {
          patch.dias_funcionamento = body.dias_funcionamento
            .map(Number)
            .filter((d) => d >= 0 && d <= 6);
        }
        if (body.almoco_ativo !== undefined) {
          patch.almoco_ativo = Boolean(body.almoco_ativo);
        }
        if (body.almoco_inicio !== undefined) {
          const v = String(body.almoco_inicio);
          if (!isValidTimeHM(v)) return jsonResponse({ erro: "Início do almoço inválido." }, 400);
          patch.almoco_inicio = v;
        }
        if (body.almoco_fim !== undefined) {
          const v = String(body.almoco_fim);
          if (!isValidTimeHM(v)) return jsonResponse({ erro: "Fim do almoço inválido." }, 400);
          patch.almoco_fim = v;
        }
        if (body.saudacao !== undefined) {
          patch.saudacao = String(body.saudacao).trim();
        }
        if (body.usar_emoji !== undefined) {
          const v = String(body.usar_emoji) === "nao" ? "nao" : "sim";
          patch.usar_emoji = v as UsarEmoji;
        }
        if (body.nome_assistente !== undefined) {
          patch.nome_assistente = String(body.nome_assistente).trim();
        }
        if (body.tom_assistente !== undefined) {
          patch.tom_assistente = String(body.tom_assistente).trim();
        }
        if (body.ia_ativa_global !== undefined) {
          patch.ia_ativa_global = Boolean(body.ia_ativa_global);
        }

        const atualizado = await repo.updateConfiguracoes(patch);
        return jsonResponse({ configuracoes: atualizado });
      }

      // 4.7 Conversas WhatsApp & botão de pausar/reativar IA por cliente + estatísticas de modelos/fallback
      if (path === "/api/admin/conversas" && method === "GET") {
        const conversas = await repo.listConversasRecentes(40);
        const porModelo: Record<string, number> = {};
        let totalRespostas = 0;
        let totalFallback = 0;

        for (const c of conversas) {
          for (const m of c.historico) {
            if (m.role === "assistant" && m.modelo) {
              totalRespostas++;
              if (m.fallback) totalFallback++;
              porModelo[m.modelo] = (porModelo[m.modelo] ?? 0) + 1;
            }
          }
        }

        return jsonResponse({
          conversas,
          estatisticas_modelos: {
            total_respostas: totalRespostas,
            total_fallback: totalFallback,
            por_modelo: porModelo,
          },
        });
      }

      if (path === "/api/admin/conversas" && method === "PATCH") {
        const body = (await req.json()) as {
          telefone?: string;
          ia_ativa?: boolean;
        };
        if (!body.telefone || body.ia_ativa === undefined) {
          return jsonResponse({ erro: "Informe telefone e ia_ativa." }, 400);
        }
        await repo.setIaAtivaTelefone(
          body.telefone,
          Boolean(body.ia_ativa),
          body.ia_ativa ? null : "Pausado manualmente pela administradora"
        );
        const conversa = await repo.getOrCreateConversa(body.telefone);
        return jsonResponse({ conversa });
      }

      // 4.8 Simulador interno da assistente no painel (testa com Gemini + banco sem chamar Meta)
      if (path === "/api/admin/simular-whatsapp" && method === "POST") {
        const body = (await req.json()) as {
          telefone?: string;
          cliente_nome?: string;
          mensagem?: string;
        };
        const telefone = normalizePhone(body.telefone || "5511999990000");
        const clienteNome = String(body.cliente_nome || "").trim();
        const mensagem = String(body.mensagem || "").trim();

        if (!mensagem) {
          return jsonResponse({ erro: "Digite uma mensagem para testar." }, 400);
        }

        const turn = await processIncomingWhatsAppTurn({
          env,
          repo,
          telefone,
          clienteNome,
          userText: mensagem,
          nowMs,
          fetchImpl,
        });

        const conversa = await repo.getOrCreateConversa(telefone);
        return jsonResponse({
          replied: turn.shouldReply,
          replyText: turn.replyText ?? null,
          pausedReason: turn.pausedReason ?? null,
          modelUsed: turn.modelUsed ?? null,
          usedFallback: turn.usedFallback ?? false,
          conversa,
        });
      }
    }

    return jsonResponse({ erro: "Rota não encontrada." }, 404);
  } catch (err) {
    console.error("[API Error]", err);
    const message = err instanceof Error ? err.message : "Erro interno no servidor.";
    return jsonResponse({ erro: message }, 500);
  }
}
