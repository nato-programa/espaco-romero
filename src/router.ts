import { processIncomingWhatsAppTurn } from "./assistant.ts";
import {
  addDaysYMD,
  buildAndValidateSession,
  computeAvailableSlotsForDate,
  computeNextSessionServices,
  formatCurrencyBRL,
  formatDuration,
  FrequenciaRecorrente,
  generateRecurringPreview,
  getDayBoundsIso,
  getEffectiveDurationMinutes,
  inspectIntervalConflicts,
  isValidDateYMD,
  isValidTimeHM,
  normalizePhone,
  phoneMatchVariants,
  saoPauloLocalToIso,
  saoPauloLocalToMs,
  toSaoPauloParts,
} from "./scheduling.ts";
import {
  Agendamento,
  Env,
  FiltroAgendamentos,
  LancamentoFinanceiro,
  Repository,
  Servico,
  SlotConflictError,
  StatusAgendamento,
  TipoLancamento,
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

const FORMAS_PAGAMENTO_VALIDAS = [
  "Pix",
  "Dinheiro",
  "Cartão de crédito",
  "Cartão de débito",
  "Transferência",
] as const;

function formatAgendamentoForView(a: Agendamento) {
  const pIni = toSaoPauloParts(a.inicio);
  const pFim = toSaoPauloParts(a.fim);
  const duracaoAtendimento = getEffectiveDurationMinutes(
    a.inicio,
    a.fim,
    a.duracao_minutos ?? 60
  );
  return {
    ...a,
    data: pIni.date,
    data_br: pIni.dateBR,
    dia_semana: pIni.weekdayName,
    horario: pIni.time,
    horario_fim: pFim.time,
    duracao_atendimento_minutos: duracaoAtendimento,
    duracao_atendimento_formatada: formatDuration(duracaoAtendimento),
    preco_formatado:
      a.preco_centavos !== undefined ? formatCurrencyBRL(a.preco_centavos) : "",
    valor_pago_formatado:
      a.valor_pago_centavos !== null && a.valor_pago_centavos !== undefined
        ? formatCurrencyBRL(a.valor_pago_centavos)
        : null,
  };
}

function formatLancamentoForView(l: LancamentoFinanceiro) {
  const [y, m, d] = l.data.split("-");
  return {
    ...l,
    data_br: y && m && d ? `${d}/${m}/${y}` : l.data,
    valor_formatado: formatCurrencyBRL(l.valor_centavos),
  };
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

    if (path === "/api/public/sessao-proximos" && method === "GET") {
      const data = String(url.searchParams.get("data") ?? "").trim();
      const inicio = String(url.searchParams.get("inicio") ?? "").trim();

      if (!isValidDateYMD(data) || !isValidTimeHM(inicio)) {
        return jsonResponse(
          { erro: "Informe data (YYYY-MM-DD) e horário (HH:MM) válidos." },
          400
        );
      }

      const [servicosAtivos, config] = await Promise.all([
        repo.listServicos(true),
        repo.getConfiguracoes(),
      ]);
      const bounds = getDayBoundsIso(data);
      const [agendamentos, bloqueios] = await Promise.all([
        repo.listAgendamentosRange(bounds.startIso, bounds.endIso),
        repo.listBloqueiosRange(bounds.startIso, bounds.endIso),
      ]);

      const disponiveis = computeNextSessionServices({
        dateStr: data,
        startAfterTimeStr: inicio,
        servicosAtivos,
        config,
        agendamentos,
        bloqueios,
        nowMs,
      });

      return jsonResponse({
        data,
        inicio,
        servicos: disponiveis.map((s) => ({
          id: s.id,
          nome: s.nome,
          preco_centavos: s.preco_centavos,
          preco_formatado: formatCurrencyBRL(s.preco_centavos),
          duracao_minutos: s.duracao_minutos,
          duracao_formatada: formatDuration(s.duracao_minutos),
          horario_inicio: s.horario_inicio,
          horario_fim: s.horario_fim,
        })),
      });
    }

    if (path === "/api/public/agendamentos" && method === "POST") {
      const body = (await req.json()) as Record<string, unknown>;
      const rawIds = Array.isArray(body.servico_ids)
        ? body.servico_ids.map(Number).filter((n) => n > 0)
        : body.servico_id
        ? [Number(body.servico_id)]
        : [];
      const data = String(body.data ?? "").trim();
      const horario = String(body.horario ?? "").trim();
      const clienteNome = String(body.cliente_nome ?? "").trim();
      const clienteTelefone = normalizePhone(String(body.cliente_telefone ?? ""));

      if (rawIds.length === 0 || !isValidDateYMD(data) || !isValidTimeHM(horario)) {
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

      // Verifica se a cliente está bloqueada pela administradora
      const clienteExistente = await repo.getClienteByTelefone(clienteTelefone);
      if (clienteExistente?.bloqueado) {
        return jsonResponse(
          {
            erro: "Não foi possível concluir seu agendamento online. Por favor, entre em contato diretamente com o Espaço Romero.",
          },
          403
        );
      }

      const [servicosCarregados, config] = await Promise.all([
        Promise.all(rawIds.map((sid) => repo.getServicoById(sid))),
        repo.getConfiguracoes(),
      ]);
      const servicos: Servico[] = [];
      for (const s of servicosCarregados) {
        if (!s || !s.ativo) {
          return jsonResponse({ erro: "Serviço indisponível." }, 404);
        }
        servicos.push(s);
      }

      const bounds = getDayBoundsIso(data);
      const [agendamentos, bloqueios] = await Promise.all([
        repo.listAgendamentosRange(bounds.startIso, bounds.endIso),
        repo.listBloqueiosRange(bounds.startIso, bounds.endIso),
      ]);

      // Idempotência para agendamento único repetido pelo mesmo telefone + serviço + data/hora
      if (servicos.length === 1) {
        const servico = servicos[0];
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
      }

      // Página pública NUNCA permite override de bloqueios, folga, almoço ou expediente
      const validacao = buildAndValidateSession({
        dateStr: data,
        startTimeStr: horario,
        servicos,
        config,
        agendamentos,
        bloqueios,
        nowMs,
        allowPastSlots: false,
      });

      if (validacao.motivoPassado) {
        return jsonResponse({ erro: validacao.motivoPassado }, 409);
      }
      if (validacao.conflitoAgendamento || validacao.motivosBloqueio.length > 0) {
        return jsonResponse(
          {
            erro:
              validacao.motivosBloqueio[0] ||
              "Esse horário não comporta todos os procedimentos selecionados. Escolha outro horário livre.",
          },
          409
        );
      }

      const sessaoId = servicos.length > 1 ? crypto.randomUUID() : null;
      const criados: Agendamento[] = [];

      try {
        await repo.updateClienteNomeConversa(clienteTelefone, clienteNome);
        for (const seg of validacao.segments) {
          const criado = await repo.createAgendamento({
            cliente_nome: clienteNome,
            cliente_telefone: clienteTelefone,
            servico_id: seg.servico.id,
            inicio: seg.inicioIso,
            fim: seg.fimIso,
            status: "confirmado",
            origem: "site",
            ia_ativa: true,
            sessao_id: sessaoId,
            override_bloqueio: false,
          });
          criados.push(criado);
        }

        const primeiroSeg = validacao.segments[0];
        const ultimoSeg = validacao.segments[validacao.segments.length - 1];
        const pIni = toSaoPauloParts(primeiroSeg.inicioIso);
        const nomesServicos = servicos.map((s) => s.nome).join(" + ");

        return jsonResponse(
          {
            confirmacao: {
              id: criados[0].id,
              sessao_id: sessaoId,
              cliente_nome: clienteNome,
              servico_nome: nomesServicos,
              preco_centavos: validacao.precoTotalCentavos,
              preco_formatado: formatCurrencyBRL(validacao.precoTotalCentavos),
              duracao_minutos: validacao.duracaoTotalMinutos,
              duracao_formatada: formatDuration(validacao.duracaoTotalMinutos),
              data: pIni.date,
              data_br: pIni.dateBR,
              dia_semana: pIni.weekdayName,
              horario: primeiroSeg.horarioInicio,
              horario_fim: ultimoSeg.horarioFim,
              itens: criados.map((c, idx) => ({
                id: c.id,
                servico_nome: validacao.segments[idx].servico.nome,
                preco_formatado: formatCurrencyBRL(
                  validacao.segments[idx].servico.preco_centavos
                ),
                horario: validacao.segments[idx].horarioInicio,
                horario_fim: validacao.segments[idx].horarioFim,
              })),
            },
          },
          201
        );
      } catch (err) {
        // Se algum item posterior falhar por concorrência, cancela os já inseridos nesta tentativa (sem DELETE)
        for (const c of criados) {
          await repo.updateAgendamento(c.id, { status: "cancelado" });
        }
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
            repo.listAgendamentosRange(startBounds.startIso, endBounds.startIso),
            repo.listBloqueiosRange(startBounds.startIso, endBounds.startIso),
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
          agendamentos: agendamentos.map(formatAgendamentoForView),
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

      // 4.1a Resumo mensal para o calendário da Agenda (contagem de agendamentos, receita prevista e bloqueios por dia)
      if (path === "/api/admin/agenda-mes" && method === "GET") {
        const hojeParts = toSaoPauloParts(nowMs);
        const ano = Number(url.searchParams.get("ano")) || Number(hojeParts.date.slice(0, 4));
        const mes = Number(url.searchParams.get("mes")) || Number(hojeParts.date.slice(5, 7));

        if (!Number.isInteger(ano) || ano < 2020 || ano > 2100 || !Number.isInteger(mes) || mes < 1 || mes > 12) {
          return jsonResponse({ erro: "Ano ou mês inválidos." }, 400);
        }

        const mesPad = String(mes).padStart(2, "0");
        const lastDay = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
        const dataInicio = `${ano}-${mesPad}-01`;
        const dataFim = `${ano}-${mesPad}-${String(lastDay).padStart(2, "0")}`;
        const dataFimExclusiva = addDaysYMD(dataFim, 1);

        const startBounds = getDayBoundsIso(dataInicio);
        const endBounds = getDayBoundsIso(dataFimExclusiva);

        const [agendamentos, bloqueios] = await Promise.all([
          repo.listAgendamentosRange(startBounds.startIso, endBounds.startIso),
          repo.listBloqueiosRange(startBounds.startIso, endBounds.startIso),
        ]);

        const dias: Record<
          string,
          {
            total_agendamentos: number;
            receita_centavos: number;
            tem_bloqueio: boolean;
            total_bloqueios: number;
          }
        > = {};

        const ensureDia = (ymd: string) => {
          if (!dias[ymd]) {
            dias[ymd] = {
              total_agendamentos: 0,
              receita_centavos: 0,
              tem_bloqueio: false,
              total_bloqueios: 0,
            };
          }
          return dias[ymd];
        };

        for (const a of agendamentos) {
          if (a.status === "cancelado") continue;
          const ymd = toSaoPauloParts(a.inicio).date;
          if (ymd < dataInicio || ymd > dataFim) continue;
          const entry = ensureDia(ymd);
          entry.total_agendamentos++;
          entry.receita_centavos += Number(a.preco_centavos ?? 0);
        }

        for (const b of bloqueios) {
          const dIni = toSaoPauloParts(b.inicio).date;
          const dFim = toSaoPauloParts(b.fim).date;
          let cur = dIni < dataInicio ? dataInicio : dIni;
          const limit = dFim > dataFim ? dataFim : dFim;
          while (cur <= limit) {
            const entry = ensureDia(cur);
            entry.tem_bloqueio = true;
            entry.total_bloqueios++;
            cur = addDaysYMD(cur, 1);
          }
        }

        return jsonResponse({
          ano,
          mes,
          data_inicio: dataInicio,
          data_fim: dataFim,
          dias,
        });
      }

      // 4.1b Lista completa de todos os agendamentos (futuros e passados) com filtros
      if (path === "/api/admin/agendamentos" && method === "GET") {
        const dataInicioParam = String(url.searchParams.get("data_inicio") ?? "").trim();
        const dataFimParam = String(url.searchParams.get("data_fim") ?? "").trim();
        const clienteParam = String(url.searchParams.get("cliente") ?? "").trim();
        const servicoParam = url.searchParams.get("servico_id");
        const statusParam = String(url.searchParams.get("status") ?? "todos").trim();

        const filtro: FiltroAgendamentos = {
          nowIso: new Date(nowMs).toISOString(),
        };
        if (dataInicioParam && isValidDateYMD(dataInicioParam)) {
          filtro.dataInicioIso = getDayBoundsIso(dataInicioParam).startIso;
        }
        if (dataFimParam && isValidDateYMD(dataFimParam)) {
          filtro.dataFimIso = getDayBoundsIso(dataFimParam).endIso;
        }
        if (clienteParam) filtro.cliente = clienteParam;
        if (servicoParam && Number(servicoParam) > 0) {
          filtro.servicoId = Number(servicoParam);
        }
        if (
          ["confirmado", "pendente", "cancelado", "concluido", "realizado", "todos"].includes(
            statusParam
          )
        ) {
          filtro.status = statusParam as FiltroAgendamentos["status"];
        }

        const lista = await repo.listAllAgendamentos(filtro);
        return jsonResponse({
          total: lista.length,
          agendamentos: lista.map(formatAgendamentoForView),
        });
      }

      // 4.2 Criar agendamento manual pelo painel (suporta sessão multi-procedimento + override de bloqueio)
      if (path === "/api/admin/agendamentos" && method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        const clienteNome = String(body.cliente_nome ?? "").trim();
        const clienteTelefone = normalizePhone(String(body.cliente_telefone ?? ""));
        const rawIds = Array.isArray(body.servico_ids)
          ? body.servico_ids.map(Number).filter((n) => n > 0)
          : body.servico_id
          ? [Number(body.servico_id)]
          : [];
        const data = String(body.data ?? "").trim();
        const horario = String(body.horario ?? "").trim();
        const overrideConfirmado = Boolean(
          body.override_bloqueio || body.confirmar_override
        );

        if (!clienteNome || rawIds.length === 0 || !isValidDateYMD(data) || !isValidTimeHM(horario)) {
          return jsonResponse({ erro: "Preencha cliente, serviço, data e horário." }, 400);
        }

        const [servicosCarregados, config] = await Promise.all([
          Promise.all(rawIds.map((sid) => repo.getServicoById(sid))),
          repo.getConfiguracoes(),
        ]);
        const servicos: Servico[] = [];
        for (const s of servicosCarregados) {
          if (!s) return jsonResponse({ erro: "Serviço não encontrado." }, 404);
          servicos.push({ ...s });
        }

        // Duração adaptável por agendamento (vale só para este atendimento, não altera catalogo_servicos)
        if (body.duracao_minutos !== undefined && body.duracao_minutos !== null && body.duracao_minutos !== "") {
          const durCustom = Math.round(Number(body.duracao_minutos));
          if (Number.isNaN(durCustom) || durCustom < 5 || durCustom > 720) {
            return jsonResponse({ erro: "Duração deste atendimento inválida (informe entre 5 min e 12h)." }, 400);
          }
          servicos[0] = { ...servicos[0], duracao_minutos: durCustom };
        }

        const bounds = getDayBoundsIso(data);
        const [agendamentosDia, bloqueiosDia] = await Promise.all([
          repo.listAgendamentosRange(bounds.startIso, bounds.endIso),
          repo.listBloqueiosRange(bounds.startIso, bounds.endIso),
        ]);

        const validacao = buildAndValidateSession({
          dateStr: data,
          startTimeStr: horario,
          servicos,
          config,
          agendamentos: agendamentosDia,
          bloqueios: bloqueiosDia,
          nowMs,
          allowPastSlots: true,
        });

        // Regra dura: override NUNCA vale para conflito com outro agendamento já marcado!
        if (validacao.conflitoAgendamento) {
          const cIni = toSaoPauloParts(validacao.conflitoAgendamento.inicio).time;
          const cFim = toSaoPauloParts(validacao.conflitoAgendamento.fim).time;
          return jsonResponse(
            {
              erro: `Conflito com outro agendamento já marcado (${validacao.conflitoAgendamento.cliente_nome}, ${cIni}–${cFim}).`,
              conflito_agendamento: true,
            },
            409
          );
        }

        // Se está bloqueado / almoço / folga / fora do expediente e a admin ainda não confirmou o override, pede confirmação explícita
        if (validacao.motivosBloqueio.length > 0 && !overrideConfirmado) {
          return jsonResponse(
            {
              erro: `Esse horário está bloqueado (${validacao.motivosBloqueio.join("; ")}). Confirma que quer abrir só para essa cliente?`,
              requer_confirmacao_override: true,
              motivos_bloqueio: validacao.motivosBloqueio,
            },
            409
          );
        }

        const sessaoId = servicos.length > 1 ? crypto.randomUUID() : null;
        const usaOverride = validacao.motivosBloqueio.length > 0 && overrideConfirmado;
        const criados: Agendamento[] = [];

        try {
          for (const seg of validacao.segments) {
            const criado = await repo.createAgendamento({
              cliente_nome: clienteNome,
              cliente_telefone: clienteTelefone || "00000000000",
              servico_id: seg.servico.id,
              inicio: seg.inicioIso,
              fim: seg.fimIso,
              status: "confirmado",
              origem: "site",
              ia_ativa: true,
              sessao_id: sessaoId,
              override_bloqueio: usaOverride,
            });
            criados.push(criado);
          }

          return jsonResponse(
            {
              agendamento: formatAgendamentoForView(criados[0]),
              agendamentos: criados.map(formatAgendamentoForView),
              sessao_id: sessaoId,
              override_bloqueio: usaOverride,
              preco_total_centavos: validacao.precoTotalCentavos,
              duracao_total_minutos: validacao.duracaoTotalMinutos,
            },
            201
          );
        } catch (err) {
          for (const c of criados) {
            await repo.updateAgendamento(c.id, { status: "cancelado" });
          }
          if (err instanceof SlotConflictError) {
            return jsonResponse({ erro: err.message, conflito_agendamento: true }, 409);
          }
          throw err;
        }
      }

      // 4.3 Editar / Confirmar / Cancelar / Concluir / Pausar IA de agendamento (com suporte a override de bloqueio)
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

        const duracaoAtualAgendamento = getEffectiveDurationMinutes(
          atual.inicio,
          atual.fim,
          servico.duracao_minutos
        );
        let duracaoEfetiva =
          body.servico_id !== undefined && Number(body.servico_id) !== atual.servico_id
            ? servico.duracao_minutos
            : duracaoAtualAgendamento;

        if (
          body.duracao_minutos !== undefined &&
          body.duracao_minutos !== null &&
          body.duracao_minutos !== ""
        ) {
          const durCustom = Math.round(Number(body.duracao_minutos));
          if (Number.isNaN(durCustom) || durCustom < 5 || durCustom > 720) {
            return jsonResponse(
              { erro: "Duração deste atendimento inválida (informe entre 5 min e 12h)." },
              400
            );
          }
          duracaoEfetiva = durCustom;
        }

        let novoInicioIso = atual.inicio;
        let novoFimIso = atual.fim;

        if (
          body.data !== undefined ||
          body.horario !== undefined ||
          body.servico_id !== undefined ||
          body.duracao_minutos !== undefined
        ) {
          const startMs = saoPauloLocalToMs(novaData, novoHorario);
          const endMs = startMs + duracaoEfetiva * 60 * 1000;
          novoInicioIso = new Date(startMs).toISOString();
          novoFimIso = new Date(endMs).toISOString();
        }

        const novoStatus = (body.status ?? atual.status) as StatusAgendamento;
        if (!["confirmado", "cancelado", "concluido"].includes(novoStatus)) {
          return jsonResponse({ erro: "Status inválido." }, 400);
        }

        const overrideConfirmado = Boolean(
          body.override_bloqueio || body.confirmar_override
        );
        let novoOverride = atual.override_bloqueio;

        if (
          novoStatus === "confirmado" &&
          (novoInicioIso !== atual.inicio ||
            novoFimIso !== atual.fim ||
            atual.status !== "confirmado")
        ) {
          const bounds = getDayBoundsIso(novaData);
          const [config, agendamentosDia, bloqueiosDia] = await Promise.all([
            repo.getConfiguracoes(),
            repo.listAgendamentosRange(bounds.startIso, bounds.endIso),
            repo.listBloqueiosRange(bounds.startIso, bounds.endIso),
          ]);

          const check = inspectIntervalConflicts({
            dateStr: novaData,
            startTimeStr: novoHorario,
            duracaoMinutos: duracaoEfetiva,
            config,
            agendamentos: agendamentosDia,
            bloqueios: bloqueiosDia,
            excludeAgendamentoId: id,
          });

          if (check.conflitoAgendamento) {
            return jsonResponse(
              {
                erro: `Conflito com outro agendamento já marcado (${check.conflitoAgendamento.cliente_nome}).`,
                conflito_agendamento: true,
              },
              409
            );
          }

          if (check.motivosBloqueio.length > 0 && !overrideConfirmado) {
            return jsonResponse(
              {
                erro: `Esse horário está bloqueado (${check.motivosBloqueio.join("; ")}). Confirma que quer abrir só para essa cliente?`,
                requer_confirmacao_override: true,
                motivos_bloqueio: check.motivosBloqueio,
              },
              409
            );
          }

          novoOverride = check.motivosBloqueio.length > 0 && overrideConfirmado;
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
            override_bloqueio: novoOverride,
            // Se cancelar/estornar um atendimento já pago, limpa dados de pagamento
            ...(novoStatus === "cancelado"
              ? {
                  forma_pagamento: null,
                  valor_pago_centavos: null,
                  pago_em: null,
                  pagamento_observacao: "",
                }
              : {}),
          });
          if (novoStatus === "cancelado") {
            await repo.deleteLancamentoPorAgendamento(id);
          }
          return jsonResponse({
            agendamento: atualizado ? formatAgendamentoForView(atualizado) : null,
          });
        } catch (err) {
          if (err instanceof SlotConflictError) {
            return jsonResponse({ erro: err.message, conflito_agendamento: true }, 409);
          }
          throw err;
        }
      }

      // 4.3a Registrar/editar pagamento e concluir agendamento (gera entrada única no Financeiro)
      const pagMatch = path.match(/^\/api\/admin\/agendamentos\/(\d+)\/pagamento$/);
      if (pagMatch && method === "POST") {
        const id = Number(pagMatch[1]);
        const atual = await repo.getAgendamentoById(id);
        if (!atual) return jsonResponse({ erro: "Agendamento não encontrado." }, 404);
        if (atual.status === "cancelado") {
          return jsonResponse(
            { erro: "Não é possível registrar pagamento em um agendamento cancelado." },
            400
          );
        }

        const body = (await req.json()) as Record<string, unknown>;
        const formaPagamento = String(body.forma_pagamento ?? "").trim();
        const valorPagoCentavos = Math.round(Number(body.valor_pago_centavos));
        const observacao = String(body.observacao ?? "").trim();

        if (
          !formaPagamento ||
          !(FORMAS_PAGAMENTO_VALIDAS as readonly string[]).includes(formaPagamento)
        ) {
          return jsonResponse(
            {
              erro: `Forma de pagamento inválida. Use: ${FORMAS_PAGAMENTO_VALIDAS.join(", ")}.`,
            },
            400
          );
        }
        if (Number.isNaN(valorPagoCentavos) || valorPagoCentavos < 0) {
          return jsonResponse({ erro: "Valor pago inválido." }, 400);
        }

        const nowIso = new Date(nowMs).toISOString();
        const atualizado = await repo.updateAgendamento(id, {
          status: "concluido",
          forma_pagamento: formaPagamento,
          valor_pago_centavos: valorPagoCentavos,
          pago_em: atual.pago_em ?? nowIso,
          pagamento_observacao: observacao,
        });
        if (!atualizado) {
          return jsonResponse({ erro: "Falha ao atualizar agendamento." }, 500);
        }

        const servicoNome = atualizado.servico_nome || "Atendimento";
        const dataAtendimento = toSaoPauloParts(atualizado.inicio).date;
        const lancamento = await repo.upsertLancamentoPorAgendamento(id, {
          tipo: "receita",
          descricao: servicoNome,
          valor_centavos: valorPagoCentavos,
          data: dataAtendimento,
          pago: true,
          forma_pagamento: formaPagamento,
          observacao,
        });

        return jsonResponse({
          agendamento: formatAgendamentoForView(atualizado),
          lancamento: formatLancamentoForView(lancamento),
        });
      }

      // 4.3d Financeiro básico (listar por período, criar lançamento manual, editar, excluir)
      if (path === "/api/admin/financeiro" && method === "GET") {
        const hoje = toSaoPauloParts(nowMs).date;
        const [anoHoje, mesHoje] = hoje.split("-").map(Number);
        const ultimoDiaMes = new Date(Date.UTC(anoHoje, mesHoje, 0)).getUTCDate();
        const defaultInicio = `${anoHoje}-${String(mesHoje).padStart(2, "0")}-01`;
        const defaultFim = `${anoHoje}-${String(mesHoje).padStart(2, "0")}-${String(ultimoDiaMes).padStart(2, "0")}`;

        const dataInicioParam = String(url.searchParams.get("data_inicio") ?? "").trim();
        const dataFimParam = String(url.searchParams.get("data_fim") ?? "").trim();
        const dataInicio = isValidDateYMD(dataInicioParam) ? dataInicioParam : defaultInicio;
        const dataFim = isValidDateYMD(dataFimParam) ? dataFimParam : defaultFim;

        const lancamentos = await repo.listLancamentosRange(dataInicio, dataFim);

        let totalReceitas = 0;
        let totalDespesas = 0;
        const porServicoMap = new Map<
          string,
          { servico_id: number | null; servico_nome: string; quantidade: number; valor_total_centavos: number }
        >();

        for (const l of lancamentos) {
          if (l.tipo === "receita") {
            totalReceitas += l.valor_centavos;
            if (l.servico_nome) {
              const key = l.servico_id ? `id:${l.servico_id}` : `nome:${l.servico_nome}`;
              const cur = porServicoMap.get(key) ?? {
                servico_id: l.servico_id ?? null,
                servico_nome: l.servico_nome,
                quantidade: 0,
                valor_total_centavos: 0,
              };
              cur.quantidade += 1;
              cur.valor_total_centavos += l.valor_centavos;
              porServicoMap.set(key, cur);
            }
          } else {
            totalDespesas += l.valor_centavos;
          }
        }
        const saldo = totalReceitas - totalDespesas;
        const porServico = Array.from(porServicoMap.values())
          .sort(
            (a, b) =>
              b.valor_total_centavos - a.valor_total_centavos ||
              b.quantidade - a.quantidade ||
              a.servico_nome.localeCompare(b.servico_nome, "pt-BR")
          )
          .map((item) => ({
            ...item,
            valor_total_formatado: formatCurrencyBRL(item.valor_total_centavos),
          }));

        return jsonResponse({
          data_inicio: dataInicio,
          data_fim: dataFim,
          total_lancamentos: lancamentos.length,
          total_receitas_centavos: totalReceitas,
          total_receitas_formatado: formatCurrencyBRL(totalReceitas),
          total_despesas_centavos: totalDespesas,
          total_despesas_formatado: formatCurrencyBRL(totalDespesas),
          saldo_centavos: saldo,
          saldo_formatado: formatCurrencyBRL(saldo),
          por_servico: porServico,
          lancamentos: lancamentos.map(formatLancamentoForView),
        });
      }

      if (path === "/api/admin/financeiro" && method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        const tipo = String(body.tipo ?? "").trim() as TipoLancamento;
        const descricao = String(body.descricao ?? "").trim();
        const valorCentavos = Math.round(Number(body.valor_centavos));
        const data = String(body.data ?? "").trim();
        const pago = body.pago !== undefined ? Boolean(body.pago) : true;
        const formaPagamento = body.forma_pagamento
          ? String(body.forma_pagamento).trim()
          : null;
        const observacao = String(body.observacao ?? "").trim();

        if (tipo !== "receita" && tipo !== "despesa") {
          return jsonResponse({ erro: "Tipo deve ser receita ou despesa." }, 400);
        }
        if (!descricao) {
          return jsonResponse({ erro: "Informe a descrição do lançamento." }, 400);
        }
        if (Number.isNaN(valorCentavos) || valorCentavos < 0) {
          return jsonResponse({ erro: "Informe um valor válido." }, 400);
        }
        if (!isValidDateYMD(data)) {
          return jsonResponse({ erro: "Informe uma data válida (YYYY-MM-DD)." }, 400);
        }

        const criado = await repo.createLancamento({
          tipo,
          descricao,
          valor_centavos: valorCentavos,
          data,
          pago,
          forma_pagamento: formaPagamento,
          observacao,
          agendamento_id: null,
        });

        return jsonResponse({ lancamento: formatLancamentoForView(criado) }, 201);
      }

      const finMatch = path.match(/^\/api\/admin\/financeiro\/(\d+)$/);
      if (finMatch && method === "PATCH") {
        const id = Number(finMatch[1]);
        const atual = await repo.getLancamentoById(id);
        if (!atual) return jsonResponse({ erro: "Lançamento não encontrado." }, 404);

        const body = (await req.json()) as Record<string, unknown>;
        const patch: Record<string, unknown> = {};

        if (body.tipo !== undefined) {
          const t = String(body.tipo);
          if (t !== "receita" && t !== "despesa") {
            return jsonResponse({ erro: "Tipo inválido." }, 400);
          }
          patch.tipo = t;
        }
        if (body.descricao !== undefined) {
          const d = String(body.descricao).trim();
          if (!d) return jsonResponse({ erro: "Descrição obrigatória." }, 400);
          patch.descricao = d;
        }
        if (body.valor_centavos !== undefined) {
          const v = Math.round(Number(body.valor_centavos));
          if (Number.isNaN(v) || v < 0) {
            return jsonResponse({ erro: "Valor inválido." }, 400);
          }
          patch.valor_centavos = v;
        }
        if (body.data !== undefined) {
          const dt = String(body.data).trim();
          if (!isValidDateYMD(dt)) {
            return jsonResponse({ erro: "Data inválida." }, 400);
          }
          patch.data = dt;
        }
        if (body.pago !== undefined) patch.pago = Boolean(body.pago);
        if (body.forma_pagamento !== undefined) {
          patch.forma_pagamento = body.forma_pagamento
            ? String(body.forma_pagamento).trim()
            : null;
        }
        if (body.observacao !== undefined) {
          patch.observacao = String(body.observacao).trim();
        }

        const atualizado = await repo.updateLancamento(id, patch);
        return jsonResponse({
          lancamento: atualizado ? formatLancamentoForView(atualizado) : null,
        });
      }

      if (finMatch && method === "DELETE") {
        const id = Number(finMatch[1]);
        const atual = await repo.getLancamentoById(id);
        if (!atual) return jsonResponse({ erro: "Lançamento não encontrado." }, 404);
        if (atual.agendamento_id !== null) {
          return jsonResponse(
            {
              erro: "Este lançamento veio de um agendamento concluído. Para removê-lo, edite ou cancele/estorne o agendamento.",
            },
            400
          );
        }
        // Excluir lançamento manual nunca apaga nenhum agendamento
        const ok = await repo.deleteLancamento(id);
        return jsonResponse({ removido: ok });
      }

      // 4.3b Clientes (listar, ficha com histórico, editar nome/telefone)
      if (path === "/api/admin/clientes" && method === "GET") {
        const busca = String(url.searchParams.get("busca") ?? "").trim();
        const clientes = await repo.listClientesComResumo(
          new Date(nowMs).toISOString(),
          busca
        );
        return jsonResponse({
          total: clientes.length,
          clientes: clientes.map((c) => ({
            ...c,
            ultimo_atendimento_br: c.ultimo_atendimento
              ? `${toSaoPauloParts(c.ultimo_atendimento).dateBR} ${toSaoPauloParts(c.ultimo_atendimento).time}`
              : null,
            proximo_agendamento_br: c.proximo_agendamento
              ? `${toSaoPauloParts(c.proximo_agendamento).dateBR} ${toSaoPauloParts(c.proximo_agendamento).time}`
              : null,
            total_gasto_formatado: formatCurrencyBRL(c.total_gasto_centavos),
          })),
        });
      }

      const cliMatch = path.match(/^\/api\/admin\/clientes\/(\d+)$/);
      if (cliMatch && method === "GET") {
        const id = Number(cliMatch[1]);
        const cliente = await repo.getClienteById(id);
        if (!cliente) return jsonResponse({ erro: "Cliente não encontrado." }, 404);

        const [historico, resumos] = await Promise.all([
          repo.listAgendamentosPorTelefone(cliente.telefone),
          repo.listClientesComResumo(new Date(nowMs).toISOString()),
        ]);
        const resumo = resumos.find((r) => r.id === id);

        return jsonResponse({
          cliente: {
            ...cliente,
            total_atendimentos: resumo?.total_atendimentos ?? 0,
            total_realizados: resumo?.total_realizados ?? 0,
            total_gasto_centavos: resumo?.total_gasto_centavos ?? 0,
            total_gasto_formatado: formatCurrencyBRL(
              resumo?.total_gasto_centavos ?? 0
            ),
            ultimo_atendimento_br: resumo?.ultimo_atendimento
              ? `${toSaoPauloParts(resumo.ultimo_atendimento).dateBR} ${toSaoPauloParts(resumo.ultimo_atendimento).time}`
              : null,
            proximo_agendamento_br: resumo?.proximo_agendamento
              ? `${toSaoPauloParts(resumo.proximo_agendamento).dateBR} ${toSaoPauloParts(resumo.proximo_agendamento).time}`
              : null,
          },
          historico: historico.map(formatAgendamentoForView),
        });
      }

      if (cliMatch && method === "PATCH") {
        const id = Number(cliMatch[1]);
        const body = (await req.json()) as {
          nome?: string;
          telefone?: string;
          data_nascimento?: string | null;
          anotacoes?: string;
          bloqueado?: boolean;
        };
        if (
          body.data_nascimento !== undefined &&
          body.data_nascimento !== null &&
          body.data_nascimento !== "" &&
          !isValidDateYMD(String(body.data_nascimento))
        ) {
          return jsonResponse(
            { erro: "Data de nascimento inválida (use YYYY-MM-DD)." },
            400
          );
        }
        try {
          const atualizado = await repo.updateCliente(
            id,
            {
              nome: body.nome,
              telefone: body.telefone,
              data_nascimento: body.data_nascimento,
              anotacoes: body.anotacoes,
              bloqueado: body.bloqueado,
            },
            new Date(nowMs).toISOString()
          );
          if (!atualizado) {
            return jsonResponse({ erro: "Cliente não encontrado." }, 404);
          }
          await repo.updateClienteNomeConversa(atualizado.telefone, atualizado.nome);
          return jsonResponse({ cliente: atualizado });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Erro ao atualizar cliente.";
          return jsonResponse({ erro: msg }, 400);
        }
      }

      // 4.3c Agendamento Recorrente (prévia, criação em série e cancelar futuros da série)
      if (
        (path === "/api/admin/recorrente/previa" || path === "/api/admin/recorrente") &&
        method === "POST"
      ) {
        const body = (await req.json()) as Record<string, unknown>;
        const clienteId = body.cliente_id ? Number(body.cliente_id) : null;
        let clienteNome = String(body.cliente_nome ?? "").trim();
        let clienteTelefone = normalizePhone(String(body.cliente_telefone ?? ""));

        if (clienteId) {
          const cli = await repo.getClienteById(clienteId);
          if (!cli) return jsonResponse({ erro: "Cliente não encontrado." }, 404);
          clienteNome = cli.nome;
          clienteTelefone = cli.telefone;
        }

        const servicoId = Number(body.servico_id);
        const diaSemana = Number(body.dia_semana);
        const horario = String(body.horario ?? "").trim();
        const frequencia: FrequenciaRecorrente =
          String(body.frequencia) === "quinzenal" ? "quinzenal" : "semanal";
        const dataInicio = String(body.data_inicio ?? "").trim();
        const dataFim = body.data_fim ? String(body.data_fim).trim() : undefined;
        const numOcorrencias = body.num_ocorrencias
          ? Number(body.num_ocorrencias)
          : undefined;
        const overrideBloqueio = Boolean(body.override_bloqueio);

        if (
          !servicoId ||
          Number.isNaN(diaSemana) ||
          diaSemana < 0 ||
          diaSemana > 6 ||
          !isValidTimeHM(horario) ||
          !isValidDateYMD(dataInicio) ||
          (!dataFim && !numOcorrencias)
        ) {
          return jsonResponse(
            {
              erro: "Preencha serviço, dia da semana, horário, data de início e quantidade de ocorrências ou data final.",
            },
            400
          );
        }

        if (path === "/api/admin/recorrente" && (!clienteNome || !clienteTelefone)) {
          return jsonResponse(
            { erro: "Selecione um cliente cadastrado (nome e telefone)." },
            400
          );
        }

        const [servico, config] = await Promise.all([
          repo.getServicoById(servicoId),
          repo.getConfiguracoes(),
        ]);
        if (!servico) return jsonResponse({ erro: "Serviço não encontrado." }, 404);

        let duracaoSerieMinutos = servico.duracao_minutos;
        if (
          body.duracao_minutos !== undefined &&
          body.duracao_minutos !== null &&
          body.duracao_minutos !== ""
        ) {
          const durCustom = Math.round(Number(body.duracao_minutos));
          if (Number.isNaN(durCustom) || durCustom < 5 || durCustom > 720) {
            return jsonResponse(
              { erro: "Duração deste atendimento inválida (informe entre 5 min e 12h)." },
              400
            );
          }
          duracaoSerieMinutos = durCustom;
        }

        const maxHorizonDays = dataFim ? 400 : (numOcorrencias ?? 12) * 15 + 14;
        const rangeEndDate =
          dataFim && isValidDateYMD(dataFim)
            ? addDaysYMD(dataFim, 1)
            : addDaysYMD(dataInicio, maxHorizonDays);

        const [agendamentosRange, bloqueiosRange] = await Promise.all([
          repo.listAgendamentosRange(
            getDayBoundsIso(dataInicio).startIso,
            getDayBoundsIso(rangeEndDate).endIso
          ),
          repo.listBloqueiosRange(
            getDayBoundsIso(dataInicio).startIso,
            getDayBoundsIso(rangeEndDate).endIso
          ),
        ]);

        const ocorrencias = generateRecurringPreview({
          dataInicio,
          dataFim,
          numOcorrencias,
          diaSemana,
          horario,
          frequencia,
          duracaoMinutos: duracaoSerieMinutos,
          config,
          agendamentos: agendamentosRange,
          bloqueios: bloqueiosRange,
          overrideBloqueio,
        });

        const livres = ocorrencias.filter((o) => o.status === "livre");
        const puladas = ocorrencias.filter((o) => o.status === "pulada");

        if (path === "/api/admin/recorrente/previa") {
          return jsonResponse({
            servico: {
              id: servico.id,
              nome: servico.nome,
              preco_formatado: formatCurrencyBRL(servico.preco_centavos),
              duracao_minutos: duracaoSerieMinutos,
            },
            frequencia,
            total_solicitadas: ocorrencias.length,
            total_livres: livres.length,
            total_puladas: puladas.length,
            ocorrencias,
            livres,
            puladas,
          });
        }

        const serieId = crypto.randomUUID();
        const criados: Agendamento[] = [];
        const puladasFinais = [...puladas];

        for (const oc of livres) {
          try {
            const criado = await repo.createAgendamento({
              cliente_nome: clienteNome,
              cliente_telefone: clienteTelefone,
              servico_id: servico.id,
              inicio: oc.inicio_iso,
              fim: oc.fim_iso,
              status: "confirmado",
              origem: "site",
              ia_ativa: true,
              serie_id: serieId,
              override_bloqueio: Boolean(oc.usa_override),
            });
            criados.push(criado);
          } catch (err) {
            if (err instanceof SlotConflictError) {
              puladasFinais.push({
                ...oc,
                status: "pulada",
                motivo_pulada: "Conflito detectado ao gravar (outro agendamento existente).",
              });
            } else {
              throw err;
            }
          }
        }

        return jsonResponse(
          {
            serie_id: serieId,
            criados: criados.map(formatAgendamentoForView),
            puladas: puladasFinais,
            total_criados: criados.length,
            total_puladas: puladasFinais.length,
          },
          201
        );
      }

      const serieCancelMatch = path.match(
        /^\/api\/admin\/series\/([0-9a-fA-F-]+)\/cancelar-futuros$/
      );
      if (serieCancelMatch && method === "POST") {
        const serieId = serieCancelMatch[1];
        const cancelados = await repo.cancelarSerieFutura(
          serieId,
          new Date(nowMs).toISOString()
        );
        return jsonResponse({ serie_id: serieId, cancelados });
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
