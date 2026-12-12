import { processIncomingWhatsAppTurn } from "../src/assistant.ts";
import { InMemoryRepository } from "../src/db-memory.ts";
import { handleApiRequest } from "../src/router.ts";
import {
  computeAvailableSlotsForDate,
  findNearestAvailableSlots,
  saoPauloLocalToIso,
  saoPauloLocalToMs,
} from "../src/scheduling.ts";
import { Env } from "../src/types.ts";

declare const Deno: {
  test(name: string, fn: () => Promise<void> | void): void;
};

function assert(cond: unknown, msg = "Assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

function assertEquals<T>(actual: T, expected: T, msg = ""): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${msg ? msg + " — " : ""}Expected ${e}, got ${a}`);
  }
}

// Quarta-feira, 09/12/2026 às 10:00 em São Paulo
const FIXED_NOW_MS = saoPauloLocalToMs("2026-12-09", "10:00");

function createTestEnv(): Env {
  return {
    DATABASE_URL: "postgresql://mock",
    ADMIN_PASSWORD: "admin-secret-romero",
    GEMINI_API_KEY: "test-gemini-key",
    GEMINI_MODEL: "gemini-3.5-flash-lite",
    WHATSAPP_VERIFY_TOKEN: "romero-verify-token-123",
    WHATSAPP_ACCESS_TOKEN: "meta-access-token-xyz",
    WHATSAPP_PHONE_NUMBER_ID: "9988776655",
    WHATSAPP_WABA_ID: "1122334455",
    WHATSAPP_REMINDER_TEMPLATE_NAME: "lembrete_agendamento",
    WHATSAPP_REMINDER_TEMPLATE_LANG: "pt_BR",
    WHATSAPP_REMINDER_MODE: "template",
    CRON_SECRET: "cron-secret-xyz",
  };
}

Deno.test("Catálogo inicial contém os 7 serviços do Espaço Romero com preços e durações corretos", async () => {
  const repo = new InMemoryRepository();
  const servicos = await repo.listServicos(true);
  assertEquals(servicos.length, 7);

  const alongamento = servicos.find((s) => s.nome === "Alongamento")!;
  assertEquals(alongamento.preco_centavos, 17000);
  assertEquals(alongamento.duracao_minutos, 150);

  const manutencao = servicos.find((s) => s.nome === "Manutenção de alongamento")!;
  assertEquals(manutencao.preco_centavos, 11000);
  assertEquals(manutencao.confirmar_duracao, true);

  const maoSimples = servicos.find((s) => s.nome === "Manicure mão simples")!;
  assertEquals(maoSimples.preco_centavos, 3500);
  assertEquals(maoSimples.duracao_minutos, 90);
});

Deno.test("Disponibilidade: só mostra horário se o serviço INTEIRO couber antes de almoço, bloqueio, agendamento ou fechamento", async () => {
  const repo = new InMemoryRepository();
  const config = await repo.getConfiguracoes(); // 09:00-19:00, almoço 12:00-13:00, Ter..Sáb

  // Terça-feira 15/12/2026: cria agendamento das 13:00 às 14:30 e bloqueio das 17:00 às 18:00
  await repo.createAgendamento({
    cliente_nome: "Ana",
    cliente_telefone: "5511988887777",
    servico_id: 3, // Blindagem 90 min
    inicio: saoPauloLocalToIso("2026-12-15", "13:00"),
    fim: saoPauloLocalToIso("2026-12-15", "14:30"),
    origem: "site",
  });

  await repo.createBloqueio({
    inicio: saoPauloLocalToIso("2026-12-15", "17:00"),
    fim: saoPauloLocalToIso("2026-12-15", "18:00"),
    motivo: "compromisso",
  });

  const ags = await repo.listAgendamentosRange(
    saoPauloLocalToIso("2026-12-15", "00:00"),
    saoPauloLocalToIso("2026-12-16", "00:00")
  );
  const bls = await repo.listBloqueiosRange(
    saoPauloLocalToIso("2026-12-15", "00:00"),
    saoPauloLocalToIso("2026-12-16", "00:00")
  );

  // Alongamento = 150 min (2h30):
  // Manhã (09:00 às 12:00): cabe 09:00 (termina 11:30) e 09:30 (termina 12:00). 10:00 NÃO cabe (terminaria 12:30 no almoço)!
  // Tarde (livre entre 14:30 e 17:00 = 2h30 exatas): cabe APENAS 14:30 (termina 17:00). 15:00 bate no bloqueio 17:00, e 18:00 bate no fechamento 19:00!
  const slotsAlongamento = computeAvailableSlotsForDate({
    dateStr: "2026-12-15",
    duracaoMinutos: 150,
    config,
    agendamentos: ags,
    bloqueios: bls,
    nowMs: FIXED_NOW_MS,
  });

  assertEquals(
    slotsAlongamento.map((s) => s.horario),
    ["09:00", "09:30", "14:30"]
  );

  // Domingo 13/12/2026 (salão fechado): 0 horários
  const slotsDomingo = computeAvailableSlotsForDate({
    dateStr: "2026-12-13",
    duracaoMinutos: 90,
    config,
    agendamentos: [],
    bloqueios: [],
    nowMs: FIXED_NOW_MS,
  });
  assertEquals(slotsDomingo.length, 0);
});

Deno.test("Sugestão de alternativas: encontra os 2 horários livres mais próximos quando horário está ocupado", async () => {
  const repo = new InMemoryRepository();
  const config = await repo.getConfiguracoes();

  // Ocupa manhã inteira (09:00-12:00) e início da tarde (13:00-16:00) de terça 15/12
  await repo.createBloqueio({
    inicio: saoPauloLocalToIso("2026-12-15", "09:00"),
    fim: saoPauloLocalToIso("2026-12-15", "12:00"),
    motivo: "compromisso",
  });
  await repo.createAgendamento({
    cliente_nome: "Carla",
    cliente_telefone: "5511977776666",
    servico_id: 1,
    inicio: saoPauloLocalToIso("2026-12-15", "13:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:00"),
    origem: "site",
  });

  const ags = await repo.listAgendamentosRange(
    saoPauloLocalToIso("2026-12-15", "00:00"),
    saoPauloLocalToIso("2026-12-20", "00:00")
  );
  const bls = await repo.listBloqueiosRange(
    saoPauloLocalToIso("2026-12-15", "00:00"),
    saoPauloLocalToIso("2026-12-20", "00:00")
  );

  // Cliente pede Alongamento (150 min) terça 15/12 às 14:00 -> na terça só resta 16:00 (16:00-18:30) e 16:30 (16:30-19:00)
  // Se ocuparmos 16:30-19:00 com um bloqueio rápido às 18:30, sobra 16:00 na terça e quarta 16/12 às 14:00!
  await repo.createBloqueio({
    inicio: saoPauloLocalToIso("2026-12-15", "18:30"),
    fim: saoPauloLocalToIso("2026-12-15", "19:00"),
    motivo: "saída mais cedo",
  });
  const blsAtualizados = await repo.listBloqueiosRange(
    saoPauloLocalToIso("2026-12-15", "00:00"),
    saoPauloLocalToIso("2026-12-20", "00:00")
  );

  const alternativas = findNearestAvailableSlots({
    requestedDate: "2026-12-15",
    requestedTime: "14:00",
    duracaoMinutos: 150,
    config,
    agendamentos: ags,
    bloqueios: blsAtualizados,
    nowMs: FIXED_NOW_MS,
    count: 2,
  });

  assertEquals(alternativas.length, 2);
  assertEquals(alternativas[0].data, "2026-12-15");
  assertEquals(alternativas[0].horario, "16:00");
  assertEquals(alternativas[1].data, "2026-12-16");
  assertEquals(alternativas[1].horario, "14:00");
});

Deno.test("API Pública e Painel Admin: agendamento no site, proteção contra conflito e edição pela dona", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // 1. Cria agendamento via página pública
  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_id: 1, // Alongamento 150 min
        data: "2026-12-16",
        horario: "14:00",
        cliente_nome: "Juliana Costa",
        cliente_telefone: "(11) 99123-4567",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const createdJson = await createRes.json();
  assertEquals(createdJson.confirmacao.servico_nome, "Alongamento");
  assertEquals(createdJson.confirmacao.preco_formatado, "R$ 170,00");
  assertEquals(createdJson.confirmacao.horario, "14:00");
  assertEquals(createdJson.confirmacao.horario_fim, "16:30");

  // 2. Tentar agendar outro serviço às 15:00 no mesmo dia deve falhar com 409 Conflict
  const conflictRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_id: 7,
        data: "2026-12-16",
        horario: "15:00",
        cliente_nome: "Outra Cliente",
        cliente_telefone: "(11) 99888-0000",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(conflictRes.status, 409);

  // 3. Painel admin sem senha retorna 401
  const unauthRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agenda?data=2026-12-16"),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(unauthRes.status, 401);

  // 4. Dona edita duração da Manutenção de alongamento e move o agendamento da Juliana para 14:30
  const editSrvRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/servicos/2", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!!,
      },
      body: JSON.stringify({ duracao_minutos: 105 }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(editSrvRes.status, 200);
  const editedSrv = (await editSrvRes.json()).servico;
  assertEquals(editedSrv.duracao_minutos, 105);
  assertEquals(editedSrv.confirmar_duracao, false);

  const moveAgRes = await handleApiRequest(
    new Request(
      `https://espaco-romero.pages.dev/api/admin/agendamentos/${createdJson.confirmacao.id}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Password": env.ADMIN_PASSWORD!!,
        },
        body: JSON.stringify({ horario: "14:30" }),
      }
    ),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(moveAgRes.status, 200);
});

Deno.test("Webhook Meta + Assistente Gemini: validação GET, trava de data ambígua ('terça'), confirmação, pausa de IA e lembrete 1 dia antes", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // 1. Verificação GET do Webhook da Meta
  const challengeOk = await handleApiRequest(
    new Request(
      `https://espaco-romero.pages.dev/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${env.WHATSAPP_VERIFY_TOKEN}&hub.challenge=987654`
    ),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(challengeOk.status, 200);
  assertEquals(await challengeOk.text(), "987654");

  const challengeBad = await handleApiRequest(
    new Request(
      "https://espaco-romero.pages.dev/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=987654"
    ),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(challengeBad.status, 403);

  // Mock controlado de fetch (Gemini API + Meta Graph API)
  const sentWhatsAppPayloads: Array<Record<string, unknown>> = [];
  let geminiScenario: "ambiguous_tuesday" | "confirm_tuesday" | "handoff" =
    "ambiguous_tuesday";
  const observedToolResponses: Array<Record<string, unknown>> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const urlStr = String(input);

    if (urlStr.includes("graph.facebook.com")) {
      sentWhatsAppPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.out.1" }] }), {
        status: 200,
      });
    }

    if (urlStr.includes("generativelanguage.googleapis.com")) {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const lastContent = reqBody.contents[reqBody.contents.length - 1];
      const hasFnResp = lastContent.parts?.some(
        (p: Record<string, unknown>) => p.functionResponse !== undefined
      );

      if (!hasFnResp) {
        if (geminiScenario === "ambiguous_tuesday") {
          // Simula o modelo tentando criar agendamento direto quando cliente disse apenas "terça"
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          name: "criar_agendamento",
                          args: {
                            servico_id: 1,
                            data: "2026-12-15",
                            horario: "14:00",
                            cliente_nome: "Beatriz",
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (geminiScenario === "confirm_tuesday") {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          name: "criar_agendamento",
                          args: {
                            servico_id: 1,
                            data: "2026-12-10", // Amanhã (10/12, quinta) para também testar lembrete de 1 dia antes!
                            horario: "14:00",
                            cliente_nome: "Beatriz",
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (geminiScenario === "handoff") {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          name: "transferir_para_humana",
                          args: { motivo: "Cliente pediu para falar com a dona" },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
      } else {
        const fnResp = lastContent.parts[0].functionResponse.response;
        observedToolResponses.push(fnResp);

        if (fnResp.requer_confirmacao_data) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        text: "Tenho horário livre! Só pra confirmar: seria nesta próxima terça, dia 15/12, às 14h para Alongamento (R$ 170,00)?",
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (fnResp.requer_confirmacao_resumo) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        text: String(fnResp.pergunta_sugerida),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (fnResp.ia_pausada) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "Vou chamar a dona pra te ajudar nisso, tá?" }],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      text: "Prontinho! Alongamento marcado quinta (10/12) às 14h (R$ 170,00) ✨ Te mando um lembrete um dia antes.",
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
    }

    throw new Error(`URL inesperada no mockFetch: ${urlStr}`);
  };

  function buildMetaWebhookPayload(wamid: string, text: string) {
    return {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "5511999991111", profile: { name: "Beatriz" } }],
                messages: [
                  {
                    from: "5511999991111",
                    id: wamid,
                    timestamp: "1765285200",
                    type: "text",
                    text: { body: text },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
  }

  // 2. Cliente manda "quero fazer alongamento terça 14h" -> trava impede gravar sem confirmar qual terça!
  const resTurn1 = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMetaWebhookPayload("wamid.1", "quero fazer alongamento terça 14h")
      ),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(resTurn1.status, 200);
  assertEquals(observedToolResponses[0].requer_confirmacao_data, true);
  assertEquals(sentWhatsAppPayloads.length, 1);

  // Deduplicação: reenviar o mesmo wamid.1 não envia segunda mensagem!
  await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMetaWebhookPayload("wamid.1", "quero fazer alongamento terça 14h")
      ),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(sentWhatsAppPayloads.length, 1);

  // 3. Cliente escolhe data explícita ("amanhã 14h") informando o nome -> assistente mostra resumo e pede confirmação antes de gravar!
  geminiScenario = "confirm_tuesday";
  await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMetaWebhookPayload("wamid.2", "melhor amanhã às 14h então, meu nome é Beatriz")
      ),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(sentWhatsAppPayloads.length, 2);
  // Ainda não gravou antes do "sim"
  assertEquals(
    (await repo.listAgendamentosAtivosPorTelefone("5511999991111", new Date(FIXED_NOW_MS).toISOString())).length,
    0
  );

  // 3b. Cliente confirma com "sim" -> agora sim grava no banco!
  await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMetaWebhookPayload("wamid.2b", "sim, pode confirmar")
      ),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(sentWhatsAppPayloads.length, 3);
  const ativosCliente = await repo.listAgendamentosAtivosPorTelefone(
    "5511999991111",
    new Date(FIXED_NOW_MS).toISOString()
  );
  assertEquals(ativosCliente.length, 1);
  assertEquals(ativosCliente[0].origem, "whatsapp");

  // 4. Disparo do lembrete 1 dia antes (hoje é 09/12, agendamento é 10/12!)
  const cronRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/cron/lembretes", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(cronRes.status, 200);
  const cronJson = await cronRes.json();
  assertEquals(cronJson.enviados, 1);
  assertEquals(sentWhatsAppPayloads[3].type, "template");

  // Rodar o cron de novo não reenvia lembrete duplicado!
  const cronRes2 = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/cron/lembretes", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals((await cronRes2.json()).enviados, 0);

  // 5. Cliente pede para falar com a dona -> pausa ia_ativa; próxima mensagem não dispara resposta automática!
  geminiScenario = "handoff";
  await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMetaWebhookPayload("wamid.3", "quero falar com a dona")
      ),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(sentWhatsAppPayloads.length, 5); // enviou frase de transferência

  await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildMetaWebhookPayload("wamid.4", "oi dona, está por aí?")
      ),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );
  assertEquals(
    sentWhatsAppPayloads.length,
    5,
    "Com ia_ativa = false, a IA não deve responder automaticamente"
  );
});

Deno.test("Assistente: consulta de preço, horários livres amanhã, remarcar, cancelar e usar_emoji = nao", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Desativa emojis no painel
  await repo.updateConfiguracoes({ usar_emoji: "nao" });

  let step: "preco" | "horarios_amanha" | "remarcar" | "cancelar" = "preco";
  const toolOutputs: Array<Record<string, unknown>> = [];

  // Cria um agendamento prévio para testar remarcação e cancelamento via WhatsApp
  const agCriado = await repo.createAgendamento({
    cliente_nome: "Fernanda",
    cliente_telefone: "5511988882222",
    servico_id: 1, // Alongamento
    inicio: saoPauloLocalToIso("2026-12-11", "09:00"),
    fim: saoPauloLocalToIso("2026-12-11", "11:30"),
    origem: "whatsapp",
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const urlStr = String(input);
    if (urlStr.includes("generativelanguage.googleapis.com")) {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const hasFnResp = last.parts?.some(
        (p: Record<string, unknown>) => p.functionResponse !== undefined
      );

      if (!hasFnResp) {
        if (step === "preco") {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "listar_servicos", args: {} } }] } }],
            }),
            { status: 200 }
          );
        }
        if (step === "horarios_amanha") {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "consultar_disponibilidade", args: { servico_id: 1, data: "2026-12-10" } } }] } }],
            }),
            { status: 200 }
          );
        }
        if (step === "remarcar") {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "remarcar_agendamento", args: { agendamento_id: agCriado.id, nova_data: "2026-12-11", novo_horario: "14:00" } } }] } }],
            }),
            { status: 200 }
          );
        }
        if (step === "cancelar") {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "cancelar_agendamento", args: { agendamento_id: agCriado.id } } }] } }],
            }),
            { status: 200 }
          );
        }
      } else {
        toolOutputs.push(last.parts[0].functionResponse.response);
        return new Response(
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "O Alongamento custa R$ 170,00 (2h30) 💅✨" }] } }],
          }),
          { status: 200 }
        );
      }
    }
    return new Response("{}", { status: 200 });
  };

  async function simular(mensagem: string) {
    const res = await handleApiRequest(
      new Request("https://espaco-romero.pages.dev/api/admin/simular-whatsapp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Password": env.ADMIN_PASSWORD!!,
        },
        body: JSON.stringify({
          telefone: "5511988882222",
          cliente_nome: "Fernanda",
          mensagem,
        }),
      }),
      { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
    );
    return await res.json();
  }

  // 1. "quanto custa alongamento?" + validação de remoção de emojis quando usar_emoji = nao
  const rPreco = await simular("quanto custa alongamento?");
  assert(!rPreco.replyText.includes("💅"), "Não deve conter emoji quando usar_emoji = nao");
  assert(!rPreco.replyText.includes("✨"), "Não deve conter emoji quando usar_emoji = nao");

  // 2. "quais horários livres amanhã?"
  step = "horarios_amanha";
  await simular("quais horários livres amanhã?");
  const dispOut = toolOutputs[1];
  assert(Array.isArray(dispOut.horarios_livres_no_dia) && dispOut.horarios_livres_no_dia.length > 0);

  // 3. Remarcar para dia 11/12 às 14:00
  step = "remarcar";
  await simular("remarca pro dia 11/12 às 14h");
  assertEquals(toolOutputs[2].sucesso, true);

  // 4. Cancelar agendamento
  step = "cancelar";
  await simular("preciso cancelar meu agendamento do dia 11/12");
  assertEquals(toolOutputs[3].sucesso, true);
  const agFinal = await repo.getAgendamentoById(agCriado.id);
  assertEquals(agFinal?.status, "cancelado");
});

Deno.test("Arquivos estáticos (HTML/CSS/JS) e schema SQL existem e contêm tabelas e páginas exigidas", async () => {
  const readText = async (p: string) =>
    new TextDecoder().decode(
      await (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile(p)
    );

  const schema = await readText("./sql/schema.sql");
  assert(schema.includes("CREATE TABLE IF NOT EXISTS catalogo_servicos"));
  assert(schema.includes("CREATE TABLE IF NOT EXISTS agendamentos"));
  assert(schema.includes("CREATE TABLE IF NOT EXISTS bloqueios"));
  assert(schema.includes("CREATE TABLE IF NOT EXISTS configuracoes"));

  const indexHtml = await readText("./public/index.html");
  assert(indexHtml.includes("Espaço Romero"));

  const adminHtml = await readText("./public/admin.html");
  assert(adminHtml.includes("Painel da Administradora"));
});

Deno.test("Fallback de modelos: aciona apenas em 503/429 (nunca em 400, 401 ou 404) na ordem 3.5-flash-lite -> 3.8-flash -> 4-hydrogen e registra modelo", async () => {
  const repo = new InMemoryRepository();
  // Sem passar GEMINI_MODEL nem GEMINI_FALLBACK_MODELS para validar os padrões reais do código
  const env: Env = {
    ...createTestEnv(),
    GEMINI_MODEL: undefined,
    GEMINI_FALLBACK_MODELS: undefined,
  };

  // 1. Em 503 no modelo primário (gemini-3.5-flash-lite): faz 1 retry, cai para gemini-3.8-flash e registra modelo + fallback=true
  const chamadas503: string[] = [];
  const configsPorModelo = new Map<string, Record<string, unknown>>();

  const res503 = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511977770001",
    clienteNome: "Paula",
    userText: "oi, tudo bem?",
    nowMs: FIXED_NOW_MS,
    sleepMs: async () => {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      const match = url.match(/models\/([^:]+):generateContent/);
      const model = match ? match[1] : "unknown";
      chamadas503.push(model);

      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      configsPorModelo.set(model, reqBody.generationConfig);

      if (model === "gemini-3.5-flash-lite") {
        return new Response(
          JSON.stringify({ error: { code: 503, message: "Model overloaded" } }),
          { status: 503 }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Oi! Como posso te ajudar hoje?" }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(chamadas503, [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite", // 1 retry rápido em 503
    "gemini-3.8-flash",
  ]);
  assertEquals(res503.modelUsed, "gemini-3.8-flash");
  assertEquals(res503.usedFallback, true);

  // Garante que Flash-Lite não envia thinkingConfig da linha Gemini 4 e mantém maxOutputTokens=2048
  const cfgLite = configsPorModelo.get("gemini-3.5-flash-lite")!;
  assertEquals(cfgLite.thinkingConfig, undefined);
  assertEquals(cfgLite.maxOutputTokens, 2048);
  assertEquals(cfgLite.temperature, 0.2);

  // Verifica se ficou gravado no histórico da conversa no banco
  const convPaula = await repo.getOrCreateConversa("5511977770001");
  const ultimaIa = convPaula.historico[convPaula.historico.length - 1];
  assertEquals(ultimaIa.modelo, "gemini-3.8-flash");
  assertEquals(ultimaIa.fallback, true);

  // 2. Em 429 (rate limit): cai direto sem retry; se 3.8-flash também der 429, cai pro gemini-4-hydrogen
  const chamadas429: string[] = [];
  const res429 = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511977770002",
    clienteNome: "Renata",
    userText: "oi!",
    nowMs: FIXED_NOW_MS,
    sleepMs: async () => {},
    fetchImpl: async (input, init) => {
      const match = String(input).match(/models\/([^:]+):generateContent/);
      const model = match ? match[1] : "unknown";
      chamadas429.push(model);

      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      configsPorModelo.set(model, reqBody.generationConfig);

      if (model === "gemini-3.5-flash-lite" || model === "gemini-3.8-flash") {
        return new Response(
          JSON.stringify({ error: { code: 429, message: "Quota exceeded" } }),
          { status: 429 }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Oi, Renata! Tudo ótimo por aqui." }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(chamadas429, [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-4-hydrogen",
  ]);
  assertEquals(res429.modelUsed, "gemini-4-hydrogen");
  assertEquals(res429.usedFallback, true);

  // Garante que apenas o Hydrogen recebe thinkingConfig.thinkingLevel = "low" e sem temperature
  const cfgHydrogen = configsPorModelo.get("gemini-4-hydrogen")!;
  assertEquals(
    (cfgHydrogen.thinkingConfig as { thinkingLevel?: string })?.thinkingLevel,
    "low"
  );
  assertEquals(cfgHydrogen.temperature, undefined);
  assertEquals(cfgHydrogen.maxOutputTokens, 2048);

  // Verifica estatísticas consolidadas retornadas ao painel admin
  const statsRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/conversas", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD!! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  const statsJson = await statsRes.json();
  assertEquals(statsJson.estatisticas_modelos.total_respostas, 2);
  assertEquals(statsJson.estatisticas_modelos.total_fallback, 2);
  assertEquals(statsJson.estatisticas_modelos.por_modelo["gemini-3.8-flash"], 1);
  assertEquals(statsJson.estatisticas_modelos.por_modelo["gemini-4-hydrogen"], 1);

  // 3. Em 400, 401 e 404: NÃO pode fazer retry nem trocar para modelo de fallback!
  for (const fatalStatus of [400, 401, 404]) {
    const chamadasFatais: string[] = [];
    let erroCapturado = false;

    try {
      await processIncomingWhatsAppTurn({
        env,
        repo,
        telefone: `5511977770${fatalStatus}`,
        clienteNome: "Teste Erro",
        userText: "teste",
        nowMs: FIXED_NOW_MS,
        sleepMs: async () => {},
        fetchImpl: async (input) => {
          const match = String(input).match(/models\/([^:]+):generateContent/);
          chamadasFatais.push(match ? match[1] : "unknown");
          return new Response(`Config error ${fatalStatus}`, { status: fatalStatus });
        },
      });
    } catch (err) {
      erroCapturado = true;
      assert(
        String(err).includes(String(fatalStatus)),
        `Erro deveria mencionar status ${fatalStatus}`
      );
    }

    assert(erroCapturado, `Status ${fatalStatus} deveria lançar erro imediatamente`);
    assertEquals(
      chamadasFatais,
      ["gemini-3.5-flash-lite"],
      `Status ${fatalStatus} não deve tentar retry nem fallback`
    );
  }
});

Deno.test("1. Agendamento sem nome: assistente pede o nome e NÃO grava o agendamento", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const toolResps: Array<Record<string, unknown>> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("graph.facebook.com")) {
      return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 });
    }
    const reqBody = JSON.parse(String(init?.body ?? "{}"));
    const last = reqBody.contents[reqBody.contents.length - 1];
    const fnResp = last.parts?.find((p: Record<string, unknown>) => p.functionResponse)?.functionResponse?.response;

    if (!fnResp) {
      // Mesmo se o modelo tentar chamar criar_agendamento sem a cliente ter dito o nome (ou inventar "Cliente"):
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                functionCall: {
                  name: "criar_agendamento",
                  args: { servico_id: 1, data: "2026-12-15", horario: "14:00", cliente_nome: "Cliente" },
                },
              }],
            },
          }],
        }),
        { status: 200 }
      );
    }

    toolResps.push(fnResp);
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            role: "model",
            parts: [{ text: "Pra eu confirmar seu horário, qual é o seu nome?" }],
          },
        }],
      }),
      { status: 200 }
    );
  };

  const webhookRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [{
          changes: [{
            value: {
              contacts: [{ wa_id: "5511966661111", profile: { name: "~ ✨" } }],
              messages: [{
                from: "5511966661111",
                id: "wamid.noname.1",
                type: "text",
                text: { body: "quero alongamento dia 15/12 às 14h" },
              }],
            },
          }],
        }],
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetch }
  );

  assertEquals(webhookRes.status, 200);
  const body = await webhookRes.json();
  assert(
    body.processed[0].replyText.toLowerCase().includes("qual é o seu nome"),
    "Deve perguntar o nome da cliente"
  );
  assertEquals(toolResps[0]?.sucesso, false);
  assertEquals(toolResps[0]?.requer_nome_cliente, true);

  const agendamentos = await repo.listAgendamentosAtivosPorTelefone(
    "5511966661111",
    new Date(FIXED_NOW_MS).toISOString()
  );
  assertEquals(agendamentos.length, 0, "Não pode gravar agendamento sem o nome da cliente");
});

Deno.test("2. Nome informado: o nome é salvo em conversas_whatsapp e no agendamento", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Simula histórico onde a assistente mostrou o resumo e pediu o nome para Alongamento 15/12 às 14:00
  await repo.appendMensagemConversa("5511966662222", {
    role: "user",
    text: "quero alongamento dia 15/12 às 14h",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });
  await repo.appendMensagemConversa("5511966662222", {
    role: "assistant",
    text: "Tenho livre terça, 15/12 às 14:00 para Alongamento (R$ 170,00). Pra eu confirmar seu horário, qual é o seu nome?",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });

  // Turno A: cliente responde apenas "Maria"
  const resMaria = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511966662222",
    clienteNome: "",
    userText: "Maria",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find((p: Record<string, unknown>) => p.functionResponse)?.functionResponse?.response;

      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 1, data: "2026-12-15", horario: "14:00", cliente_nome: "Maria" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: String(fnResp.mensagem_confirmacao) }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(resMaria.shouldReply, true);
  assert(resMaria.replyText?.includes("Maria"));

  // Verifica se salvou em conversas_whatsapp.cliente_nome E em agendamentos.cliente_nome
  const conversaSalva = await repo.getOrCreateConversa("5511966662222");
  assertEquals(conversaSalva.cliente_nome, "Maria");

  const ags = await repo.listAgendamentosAtivosPorTelefone(
    "5511966662222",
    new Date(FIXED_NOW_MS).toISOString()
  );
  assertEquals(ags.length, 1);
  assertEquals(ags[0].cliente_nome, "Maria");

  // Verifica que o nome aparece no endpoint do painel da administradora (/api/admin/agenda)
  const adminRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agenda?data=2026-12-15&modo=dia", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD!! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  const adminJson = await adminRes.json();
  assertEquals(adminJson.agendamentos[0].cliente_nome, "Maria");
});

Deno.test("3. Nome já conhecido: a assistente não pergunta o nome de novo", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  await repo.updateClienteNomeConversa("5511966662222", "Maria");
  await repo.appendMensagemConversa("5511966662222", {
    role: "user",
    text: "quero marcar blindagem dia 17/12 às 10h",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });
  await repo.appendMensagemConversa("5511966662222", {
    role: "assistant",
    text: "Resumo: Blindagem nas unhas naturais para quinta, 17/12 às 10:00 (R$ 90,00), no nome de Maria. Posso confirmar?",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });

  let systemPromptVisto = "";
  const segundosToolResps: Array<Record<string, unknown>> = [];

  await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511966662222",
    clienteNome: "",
    userText: "sim",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      systemPromptVisto = reqBody.systemInstruction.parts[0].text;
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find((p: Record<string, unknown>) => p.functionResponse)?.functionResponse?.response;

      if (!fnResp) {
        // Mesmo omitindo cliente_nome nos args, deve usar "Maria" já salvo sem pedir de novo!
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 3, data: "2026-12-17", horario: "10:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      segundosToolResps.push(fnResp);
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: String(fnResp.mensagem_confirmacao) }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assert(
    systemPromptVisto.includes('"Maria" (NOME JÁ CADASTRADO'),
    "Prompt deve informar que o nome Maria já é conhecido para não perguntar de novo"
  );
  assertEquals(segundosToolResps[0]?.sucesso, true);
  assertEquals(segundosToolResps[0]?.requer_nome_cliente, undefined);

  const todosAgs = await repo.listAgendamentosAtivosPorTelefone(
    "5511966662222",
    new Date(FIXED_NOW_MS).toISOString()
  );
  assertEquals(todosAgs.length, 1);
  assertEquals(todosAgs[0].cliente_nome, "Maria");
});

Deno.test("4. Confirmação duplicada do mesmo telefone/serviço/data/hora: não cria segundo agendamento e responde 'já está agendado'", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Agendamento já existente da Maria (5511966663333) para terça 15/12 às 14:00
  await repo.updateClienteNomeConversa("5511966663333", "Maria");
  await repo.createAgendamento({
    cliente_nome: "Maria",
    cliente_telefone: "5511966663333",
    servico_id: 1, // Alongamento
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:30"),
    origem: "whatsapp",
  });

  // Teste 4: Mesma cliente (5511966663333) manda "isso" novamente confirmando o mesmo horário
  const idempotentOutputs: Array<Record<string, unknown>> = [];
  const resDuplicada = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511966663333",
    clienteNome: "",
    userText: "isso",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find((p: Record<string, unknown>) => p.functionResponse)?.functionResponse?.response;

      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 1, data: "2026-12-15", horario: "14:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      idempotentOutputs.push(fnResp);
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: String(fnResp.mensagem_confirmacao) }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(idempotentOutputs[0]?.sucesso, true);
  assertEquals(idempotentOutputs[0]?.ja_estava_agendado, true);
  assertEquals(
    resDuplicada.replyText,
    "Já está agendado! Seu alongamento está marcado para terça, 15/12 às 14h, no nome de Maria."
  );

  const agsMaria = await repo.listAgendamentosAtivosPorTelefone(
    "5511966663333",
    new Date(FIXED_NOW_MS).toISOString()
  );
  assertEquals(agsMaria.length, 1, "Não deve criar segundo agendamento para a mesma cliente");
});

Deno.test("5. Mesmo horário ocupado por outro telefone: responde que está ocupado e oferece alternativas", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.createAgendamento({
    cliente_nome: "Maria",
    cliente_telefone: "5511966663333",
    servico_id: 1,
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:30"),
    origem: "whatsapp",
  });

  // Outro telefone (5511966664444 - Carla) pede o mesmo horário (terça 15/12 às 14:00)
  await repo.updateClienteNomeConversa("5511966664444", "Carla");
  const outroTelOutputs: Array<Record<string, unknown>> = [];

  const resOutraCliente = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511966664444",
    clienteNome: "",
    userText: "quero alongamento dia 15/12 às 14h",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find((p: Record<string, unknown>) => p.functionResponse)?.functionResponse?.response;

      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 1, data: "2026-12-15", horario: "14:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      outroTelOutputs.push(fnResp);
      const alts = fnResp.proximos_2_horarios_livres as Array<{ horario: string }>;
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                text: `Terça 14h já está ocupada, tenho ${alts[0].horario} ou ${alts[1].horario}. Qual você prefere?`,
              }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(outroTelOutputs[0]?.sucesso, false);
  assertEquals(outroTelOutputs[0]?.disponivel, false);
  assertEquals((outroTelOutputs[0]?.proximos_2_horarios_livres as unknown[])?.length, 2);
  assert(resOutraCliente.replyText?.includes("ocupada"));
});

Deno.test("6. Erro na resposta do Gemini ou no envio WhatsApp DEPOIS de gravar devolve sucesso com a confirmação sem duplicar", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  await repo.updateClienteNomeConversa("5511966665555", "Luciana");
  await repo.appendMensagemConversa("5511966665555", {
    role: "user",
    text: "quero alongamento dia 15/12 às 14h",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });
  await repo.appendMensagemConversa("5511966665555", {
    role: "assistant",
    text: "Resumo: Alongamento para terça, 15/12 às 14:00 (R$ 170,00), no nome de Luciana. Confirma?",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });

  // Cenário 6A: criar_agendamento grava no banco no passo 0, mas o Gemini falha (500) no passo 1 E o envio da Meta falha (500)
  let geminiCallCount = 0;
  const mockFetchFalhaPosCommit: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("graph.facebook.com")) {
      return new Response(JSON.stringify({ error: "Meta temporary failure" }), {
        status: 500,
      });
    }

    geminiCallCount++;
    if (geminiCallCount === 1) {
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                functionCall: {
                  name: "criar_agendamento",
                  args: { servico_id: 1, data: "2026-12-15", horario: "14:00" },
                },
              }],
            },
          }],
        }),
        { status: 200 }
      );
    }

    // Falha depois de o agendamento já ter sido gravado!
    return new Response("Internal Server Error after DB commit", { status: 500 });
  };

  const webhookRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [{
          changes: [{
            value: {
              messages: [{
                from: "5511966665555",
                id: "wamid.postcommit.1",
                type: "text",
                text: { body: "confirma alongamento dia 15/12 às 14h" },
              }],
            },
          }],
        }],
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS, fetchImpl: mockFetchFalhaPosCommit }
  );

  // Webhook NÃO pode devolver 500: deve devolver 200 com replied=true e o texto da confirmação!
  assertEquals(webhookRes.status, 200);
  const json1 = await webhookRes.json();
  assertEquals(json1.received, true);
  assertEquals(json1.processed[0].replied, true);
  assert(
    json1.processed[0].replyText.includes("Luciana") &&
      json1.processed[0].replyText.includes("Alongamento") &&
      json1.processed[0].replyText.includes("15/12") &&
      json1.processed[0].replyText.includes("14:00"),
    `Confirmação deveria conter dados do agendamento, veio: ${json1.processed[0].replyText}`
  );
  assertEquals(json1.processed[0].whatsappSent, false);
  assert(Boolean(json1.processed[0].deliveryError), "Deve registrar erro de entrega");
  assert(Boolean(json1.processed[0].postCommitError), "Deve registrar erro pós-gravação do Gemini");

  // Histórico da conversa deve ter sido salvo ANTES da tentativa de envio
  const conv = await repo.getOrCreateConversa("5511966665555");
  const ultimaMsg = conv.historico[conv.historico.length - 1];
  assertEquals(ultimaMsg.role, "assistant");
  assert(ultimaMsg.text.includes("Luciana"));

  // Se a cliente mandar "isso" de novo em seguida, não duplica o agendamento
  const ags = await repo.listAgendamentosAtivosPorTelefone(
    "5511966665555",
    new Date(FIXED_NOW_MS).toISOString()
  );
  assertEquals(ags.length, 1);
});

Deno.test("7. Cliente diz 'queria fazer manicure na mão amanhã' sem hora: NÃO grava agendamento e lista horários livres", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  // Quinta-feira 10/12/2026 às 22:30 -> amanhã é sexta, 11/12/2026
  const nowQuintaMs = saoPauloLocalToMs("2026-12-10", "22:30");
  await repo.updateClienteNomeConversa("5511955550001", "Renato Luís");

  const toolResps: Array<Record<string, unknown>> = [];

  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511955550001",
    clienteNome: "",
    userText: "queria fazer manicure na mão amanhã",
    nowMs: nowQuintaMs,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find(
        (p: Record<string, unknown>) => p.functionResponse
      )?.functionResponse?.response;

      if (!fnResp) {
        // Simula o modelo tentando inventar o horário 10:00 e agendar direto
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 7, data: "2026-12-11", horario: "10:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      toolResps.push(fnResp);
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: String(fnResp.resposta_sugerida) }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(toolResps[0]?.sucesso, false);
  assertEquals(toolResps[0]?.requer_horario_cliente, true);
  assert(
    Array.isArray(toolResps[0]?.horarios_sugeridos) &&
      (toolResps[0].horarios_sugeridos as string[]).length >= 2,
    "Deve retornar pelo menos 2 horários livres sugeridos"
  );
  assert(
    !res.replyText?.toLowerCase().includes("prontinho"),
    "Não pode responder 'Prontinho, marcado!' sem horário nem confirmação"
  );
  assert(
    res.replyText?.toLowerCase().includes("qual você prefere"),
    "Deve perguntar qual horário prefere"
  );

  const ags = await repo.listAgendamentosAtivosPorTelefone(
    "5511955550001",
    new Date(nowQuintaMs).toISOString()
  );
  assertEquals(ags.length, 0, "Não pode gravar agendamento quando cliente não informou hora");
});

Deno.test("8. Cliente diz 'quero fazer alongamento terça' sem hora: NÃO grava agendamento e lista horários livres", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const nowQuintaMs = saoPauloLocalToMs("2026-12-10", "22:30");
  await repo.updateClienteNomeConversa("5511955550002", "Renato Luís");

  const toolResps: Array<Record<string, unknown>> = [];

  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511955550002",
    clienteNome: "",
    userText: "quero fazer alongamento terça",
    nowMs: nowQuintaMs,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find(
        (p: Record<string, unknown>) => p.functionResponse
      )?.functionResponse?.response;

      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 1, data: "2026-12-15", horario: "09:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      toolResps.push(fnResp);
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: String(fnResp.resposta_sugerida) }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(toolResps[0]?.sucesso, false);
  assertEquals(toolResps[0]?.requer_horario_cliente, true);
  assert(
    Array.isArray(toolResps[0]?.horarios_sugeridos) &&
      (toolResps[0].horarios_sugeridos as string[]).length >= 2
  );
  assert(!res.replyText?.toLowerCase().includes("prontinho"));

  const ags = await repo.listAgendamentosAtivosPorTelefone(
    "5511955550002",
    new Date(nowQuintaMs).toISOString()
  );
  assertEquals(ags.length, 0, "Não pode gravar agendamento quando cliente disse apenas 'terça' sem hora");
});

Deno.test("9 e 10. Fluxo completo: escolhe hora livre -> resumo -> confirma com 'sim' (grava 1x) -> confirma de novo ('Já está agendado!')", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const nowQuintaMs = saoPauloLocalToMs("2026-12-10", "22:30");
  await repo.updateClienteNomeConversa("5511955550003", "Renato Luís");

  const toolHistory: Array<Record<string, unknown>> = [];

  const mockGeminiBookingFlow: typeof fetch = async (_input, init) => {
    const reqBody = JSON.parse(String(init?.body ?? "{}"));
    const last = reqBody.contents[reqBody.contents.length - 1];
    const fnResp = last.parts?.find(
      (p: Record<string, unknown>) => p.functionResponse
    )?.functionResponse?.response;

    if (!fnResp) {
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                functionCall: {
                  name: "criar_agendamento",
                  args: { servico_id: 7, data: "2026-12-11", horario: "13:30" },
                },
              }],
            },
          }],
        }),
        { status: 200 }
      );
    }

    toolHistory.push(fnResp);
    const texto =
      fnResp.resposta_sugerida ||
      fnResp.pergunta_sugerida ||
      fnResp.mensagem_confirmacao ||
      "Ok!";
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            role: "model",
            parts: [{ text: String(texto) }],
          },
        }],
      }),
      { status: 200 }
    );
  };

  // Turno 1: Cliente diz só o dia sem hora -> não grava e oferece horários livres
  await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511955550003",
    clienteNome: "",
    userText: "queria fazer manicure na mão amanhã",
    nowMs: nowQuintaMs,
    fetchImpl: mockGeminiBookingFlow,
  });
  assertEquals(toolHistory[0]?.requer_horario_cliente, true);
  assertEquals(
    (await repo.listAgendamentosAtivosPorTelefone("5511955550003", new Date(nowQuintaMs).toISOString())).length,
    0
  );

  // Turno 2: Cliente escolhe a hora livre "13:30" -> assistente mostra resumo (serviço+data+hora+preço) e pede confirmação, SEM gravar ainda
  const resResumo = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511955550003",
    clienteNome: "",
    userText: "pode ser às 13:30",
    nowMs: nowQuintaMs,
    fetchImpl: mockGeminiBookingFlow,
  });
  assertEquals(toolHistory[1]?.sucesso, false);
  assertEquals(toolHistory[1]?.requer_confirmacao_resumo, true);
  assert(resResumo.replyText?.includes("13:30") && resResumo.replyText?.includes("R$ 35,00"));
  assertEquals(
    (await repo.listAgendamentosAtivosPorTelefone("5511955550003", new Date(nowQuintaMs).toISOString())).length,
    0,
    "Só pode gravar depois do 'sim' explícito"
  );

  // Turno 3: Cliente confirma com "sim" -> grava UMA ÚNICA VEZ com serviço, data, hora, preço e nome
  const resConfirmado = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511955550003",
    clienteNome: "",
    userText: "sim",
    nowMs: nowQuintaMs,
    fetchImpl: mockGeminiBookingFlow,
  });
  assertEquals(toolHistory[2]?.sucesso, true);
  assert(resConfirmado.replyText?.includes("Renato Luís"));
  assert(resConfirmado.replyText?.includes("Manicure mão simples"));
  assert(resConfirmado.replyText?.includes("11/12"));
  assert(resConfirmado.replyText?.includes("13:30"));
  assert(resConfirmado.replyText?.includes("R$ 35,00"));

  const agsAposSim = await repo.listAgendamentosAtivosPorTelefone(
    "5511955550003",
    new Date(nowQuintaMs).toISOString()
  );
  assertEquals(agsAposSim.length, 1);
  assertEquals(agsAposSim[0].cliente_nome, "Renato Luís");

  // Turno 4 (Teste 10): Cliente confirma novamente em seguida ("sim") -> responde "Já está agendado!" sem duplicar
  const resDuplicado = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511955550003",
    clienteNome: "",
    userText: "sim",
    nowMs: nowQuintaMs,
    fetchImpl: mockGeminiBookingFlow,
  });
  assertEquals(toolHistory[3]?.ja_estava_agendado, true);
  assertEquals(
    resDuplicado.replyText,
    "Já está agendado! Seu manicure mão simples está marcado para sexta, 11/12 às 13h30, no nome de Renato Luís."
  );
  assertEquals(
    (await repo.listAgendamentosAtivosPorTelefone("5511955550003", new Date(nowQuintaMs).toISOString())).length,
    1,
    "Segunda confirmação não pode criar agendamento duplicado"
  );
});

Deno.test("11. Banco agendamentos vazio (mesmo com histórico contaminado) + pergunta 'que data você tem marcada pra mim?': responde que não há agendamento", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Contamina o histórico de conversas_whatsapp com menção antiga de Alongamento 15/12 às 14:00,
  // mas a tabela `agendamentos` está COMPLETAMENTE VAZIA.
  await repo.updateClienteNomeConversa("5511999990000", "Renato Luís");
  await repo.appendMensagemConversa("5511999990000", {
    role: "assistant",
    text: "Prontinho, Renato Luís! Alongamento marcado para terça, 15/12 às 14:00 (R$ 170,00) ✨ Te mando um lembrete um dia antes.",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });

  // Simula o modelo ignorando a ferramenta e alucinando a resposta a partir do histórico contaminado
  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511999990000",
    clienteNome: "",
    userText: "que data você tem marcada pra mim?",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                text: "Renato Luís, você tem o Alongamento (R$ 170,00, 2h30) marcado para terça-feira, 15/12, às 14:00.",
              }],
            },
          }],
        }),
        { status: 200 }
      ),
  });

  assertEquals(
    res.replyText,
    "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?"
  );
  assert(!res.replyText?.includes("15/12"));
  assert(!res.replyText?.includes("14:00"));
  assert(!res.replyText?.includes("Alongamento"));
});

Deno.test("12. Agendamento de 15/12 14:00 apagado/cancelado do banco + cliente pergunta de novo: responde sem agendamento", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.updateClienteNomeConversa("5514976043306", "Renato Luís");
  const criado = await repo.createAgendamento({
    cliente_nome: "Renato Luís",
    cliente_telefone: "5514976043306",
    servico_id: 1,
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:30"),
    origem: "whatsapp",
  });
  await repo.appendMensagemConversa("5514976043306", {
    role: "assistant",
    text: "Prontinho, Renato Luís! Alongamento marcado para terça, 15/12 às 14:00 (R$ 170,00).",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });

  // Remove/cancela o agendamento do banco
  await repo.updateAgendamento(criado.id, { status: "cancelado" });

  // Mesmo se o modelo tentar repetir o dado antigo do histórico, a trava consulta o banco real e corrige
  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5514976043306",
    clienteNome: "",
    userText: "tenho algum agendamento?",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: "Você tem Alongamento marcado para terça, 15/12 às 14:00." }],
            },
          }],
        }),
        { status: 200 }
      ),
  });

  assertEquals(
    res.replyText,
    "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?"
  );
  assert(!res.replyText?.includes("15/12"));
});

Deno.test("13. Agendamento real no banco para telefone X + pergunta feita pelo telefone Y (Teste Rápido): responde que Y não tem agendamento", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Agendamento real para telefone X (5514976043306)
  await repo.createAgendamento({
    cliente_nome: "Renato Luís",
    cliente_telefone: "5514976043306",
    servico_id: 1,
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:30"),
    origem: "whatsapp",
  });

  let promptRecebidoY = "";
  const simRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/simular-whatsapp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!!,
      },
      body: JSON.stringify({
        telefone: "5511999990000", // Telefone Y (Teste Rápido)
        mensagem: "que data você tem marcada pra mim?",
      }),
    }),
    {
      env,
      repo,
      nowMs: () => FIXED_NOW_MS,
      fetchImpl: async (_input, init) => {
        const reqBody = JSON.parse(String(init?.body ?? "{}"));
        promptRecebidoY = reqBody.systemInstruction.parts[0].text;
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  text: "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?",
                }],
              },
            }],
          }),
          { status: 200 }
        );
      },
    }
  );

  assertEquals(simRes.status, 200);
  const jsonY = await simRes.json();
  assert(
    promptRecebidoY.includes("NENHUM agendamento ativo"),
    "Telefone Y não pode herdar agendamentos do telefone X"
  );
  assert(!promptRecebidoY.includes("15/12/2026 das 14:00"));
  assertEquals(
    jsonY.replyText,
    "Você não tem nenhum agendamento marcado comigo. Quer marcar um horário?"
  );
});

Deno.test("14. Agendamento real no banco para telefone X + pergunta feita pelo telefone X: lista corretamente serviço, data e hora do banco", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.updateClienteNomeConversa("5514976043306", "Renato Luís");
  await repo.createAgendamento({
    cliente_nome: "Renato Luís",
    cliente_telefone: "5514976043306",
    servico_id: 1, // Alongamento
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:30"),
    origem: "whatsapp",
  });

  const toolCalls: string[] = [];
  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5514976043306",
    clienteNome: "",
    userText: "que data você tem marcada pra mim?",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find(
        (p: Record<string, unknown>) => p.functionResponse
      )?.functionResponse?.response;

      if (!fnResp) {
        toolCalls.push("consultar_meus_agendamentos");
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: { name: "consultar_meus_agendamentos", args: {} },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      const ag = (fnResp.agendamentos as Array<Record<string, string>>)[0];
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                text: `Renato Luís, você tem ${ag.servico_nome} marcado para ${ag.dia_semana}, ${ag.data_curta_br} às ${ag.horario}.`,
              }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assertEquals(toolCalls, ["consultar_meus_agendamentos"]);
  assert(res.replyText?.includes("Alongamento"));
  assert(res.replyText?.includes("15/12"));
  assert(res.replyText?.includes("14:00"));
});

Deno.test("15. Modelo tenta responder 'Prontinho, marcado!' apenas no texto SEM gravar em agendamentos: trava bloqueia confirmação falsa", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const nowQuintaMs = saoPauloLocalToMs("2026-12-10", "22:30");
  await repo.updateClienteNomeConversa("5511999990000", "Renato Luís");

  // Modelo pula a ferramenta `criar_agendamento` e tenta alucinar confirmação direto em texto
  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5511999990000",
    clienteNome: "",
    userText: "queria fazer manicure na mão amanhã",
    nowMs: nowQuintaMs,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                text: "Prontinho, Renato Luís! Manicure mão simples marcado para sexta, 11/12 às 10:00 (R$ 35,00) ✨ Te mando um lembrete um dia antes.",
              }],
            },
          }],
        }),
        { status: 200 }
      ),
  });

  assert(
    !res.replyText?.toLowerCase().includes("prontinho"),
    "Não pode responder 'Prontinho' sem gravação real no banco"
  );
  assert(
    !res.replyText?.toLowerCase().includes("marcado para"),
    "Não pode responder 'marcado para' sem gravação real no banco"
  );
  assertEquals(
    (await repo.listAgendamentosAtivosPorTelefone("5511999990000", new Date(nowQuintaMs).toISOString())).length,
    0
  );
});

// ============================================================================
// NOVOS TESTES: CLIENTES, LISTA DE AGENDAMENTOS, SESSÕES, RECORRENTE E OVERRIDE
// ============================================================================

Deno.test("16. Migração de clientes: 39 telefones e 41 agendamentos criam 39 clientes sem fundir homônimos nem alterar agendamentos", async () => {
  const repo = new InMemoryRepository();

  // Simula 39 telefones distintos e 41 agendamentos legados (exatamente como o banco real em 11/12/2026):
  // - Duas "Ana Julia" com telefones diferentes (NÃO podem ser fundidas)
  // - 1 telefone com 2 variações de nome ("Beatriz" 2x vs "Bia" 1x -> MODE escolhe "Beatriz")
  // Total: 39 telefones distintos, 41 agendamentos
  const snapshotAntes: Array<{
    cliente_nome: string;
    cliente_telefone: string;
    servico_id: number;
    inicio: string;
    fim: string;
  }> = [];

  // Telefone 1 e 2: duas "Ana Julia" diferentes
  const baseDate = "2026-12-15";
  const addSeed = (
    idxDayOffset: number,
    hora: string,
    horaFim: string,
    nome: string,
    tel: string,
    servicoId = 7
  ) => {
    const dt = `2026-12-${String(15 + Math.floor(idxDayOffset / 3)).padStart(2, "0")}`;
    const inicio = saoPauloLocalToIso(dt, hora);
    const fim = saoPauloLocalToIso(dt, horaFim);
    repo.seedLegacyAgendamentoForMigrationTest({
      cliente_nome: nome,
      cliente_telefone: tel,
      servico_id: servicoId,
      inicio,
      fim,
      origem: "site",
    });
    snapshotAntes.push({
      cliente_nome: nome,
      cliente_telefone: tel,
      servico_id: servicoId,
      inicio,
      fim,
    });
  };

  addSeed(0, "09:00", "10:30", "Ana Julia", "5514991000001", 1);
  addSeed(1, "10:30", "12:00", "Ana Julia", "5514991000002", 3);

  // Telefone 3: 3 agendamentos com 2 variações de nome ("Beatriz" aparece 2x, "Bia" aparece 1x)
  addSeed(2, "13:00", "14:30", "Beatriz", "5514991000003", 7);
  addSeed(3, "09:00", "10:30", "Beatriz", "5514991000003", 6);
  addSeed(4, "10:30", "12:00", "Bia", "5514991000003", 5);

  // Demais 36 telefones distintos (1 agendamento cada -> total 39 telefones e 2+3+36 = 41 agendamentos)
  const slotsHora: Array<[string, string]> = [
    ["09:00", "10:30"],
    ["10:30", "12:00"],
    ["13:00", "14:30"],
  ];
  for (let i = 4; i <= 39; i++) {
    const slotIdx = (i + 1) % 3;
    const [hIni, hFim] = slotsHora[slotIdx];
    const dayNum = 17 + Math.floor((i - 4) / 3);
    const ym = dayNum <= 31 ? `2026-12-${String(dayNum).padStart(2, "0")}` : `2027-01-${String(dayNum - 31).padStart(2, "0")}`;
    const inicio = saoPauloLocalToIso(ym, hIni);
    const fim = saoPauloLocalToIso(ym, hFim);
    const tel = `551499100${String(i).padStart(4, "0")}`;
    const nome = `Cliente ${i}`;
    repo.seedLegacyAgendamentoForMigrationTest({
      cliente_nome: nome,
      cliente_telefone: tel,
      servico_id: (i % 7) + 1,
      inicio,
      fim,
      origem: "whatsapp",
    });
    snapshotAntes.push({
      cliente_nome: nome,
      cliente_telefone: tel,
      servico_id: (i % 7) + 1,
      inicio,
      fim,
    });
  }

  assertEquals(snapshotAntes.length, 41);
  assertEquals(baseDate.length, 10);

  // Executa migração idempotente (backfill)
  const criados = await repo.backfillClientesFromAgendamentos();
  assertEquals(criados, 39, "Deve criar exatamente 39 clientes para 39 telefones distintos");

  // Rodar novamente não duplica nenhum cliente
  const criadosSegundaVez = await repo.backfillClientesFromAgendamentos();
  assertEquals(criadosSegundaVez, 0, "Migração deve ser idempotente e não duplicar telefones");

  const clientes = await repo.listClientesComResumo(new Date(FIXED_NOW_MS).toISOString());
  assertEquals(clientes.length, 39);

  // Duas "Ana Julia" devem continuar como 2 clientes distintos
  const anas = clientes.filter((c) => c.nome === "Ana Julia");
  assertEquals(anas.length, 2, "Duas clientes chamadas Ana Julia com telefones diferentes não podem ser fundidas");
  assert(anas[0].telefone !== anas[1].telefone);

  // Telefone com variação de nome deve escolher o nome mais frequente ("Beatriz")
  const beatriz = clientes.find((c) => c.telefone === "5514991000003");
  assertEquals(beatriz?.nome, "Beatriz");

  // Agendamentos continuam intactos: exatamente 41 linhas com mesma data, hora, serviço e cliente
  const todosAg = await repo.listAllAgendamentos();
  assertEquals(todosAg.length, 41, "Tabela agendamentos deve manter exatamente 41 linhas");
  for (const snap of snapshotAntes) {
    const match = todosAg.find(
      (a) =>
        a.cliente_telefone === snap.cliente_telefone &&
        a.inicio === snap.inicio &&
        a.fim === snap.fim &&
        a.servico_id === snap.servico_id &&
        a.cliente_nome === snap.cliente_nome
    );
    assert(match, `Agendamento intacto não encontrado para ${snap.cliente_nome} em ${snap.inicio}`);
  }
});

Deno.test("17. Aba de Clientes: cliente com 2 atendimentos realizados mostra total_atendimentos=2 e total_gasto=soma dos dois serviços", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // 2 atendimentos realizados para a mesma cliente:
  // Alongamento (R$ 170,00 = 17000) + Manicure pé simples (R$ 40,00 = 4000) => total R$ 210,00 (21000)
  await repo.createAgendamento({
    cliente_nome: "Camila Souza",
    cliente_telefone: "5514998887777",
    servico_id: 1, // Alongamento 17000
    inicio: saoPauloLocalToIso("2026-12-01", "10:00"),
    fim: saoPauloLocalToIso("2026-12-01", "12:30"),
    status: "concluido",
    origem: "site",
  });
  await repo.createAgendamento({
    cliente_nome: "Camila Souza",
    cliente_telefone: "5514998887777",
    servico_id: 6, // Manicure pé simples 4000
    inicio: saoPauloLocalToIso("2026-12-05", "14:00"),
    fim: saoPauloLocalToIso("2026-12-05", "15:30"),
    status: "concluido",
    origem: "whatsapp",
  });

  const res = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/clientes?busca=Camila", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );

  assertEquals(res.status, 200);
  const data = await res.json();
  assertEquals(data.clientes.length, 1);
  assertEquals(data.clientes[0].nome, "Camila Souza");
  assertEquals(data.clientes[0].total_atendimentos, 2);
  assertEquals(data.clientes[0].total_gasto_centavos, 21000);
  assertEquals(data.clientes[0].total_gasto_formatado, "R$ 210,00");

  // Abre a ficha da cliente e verifica histórico completo
  const fichaRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/clientes/${data.clientes[0].id}`, {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(fichaRes.status, 200);
  const ficha = await fichaRes.json();
  assertEquals(ficha.historico.length, 2);
});

Deno.test("18. Lista de agendamentos: filtro por cliente retorna só daquele telefone e filtro por serviço retorna só aquele serviço", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.createAgendamento({
    cliente_nome: "Fernanda Lima",
    cliente_telefone: "5514991112222",
    servico_id: 1, // Alongamento
    inicio: saoPauloLocalToIso("2026-12-15", "09:00"),
    fim: saoPauloLocalToIso("2026-12-15", "11:30"),
    origem: "site",
  });
  await repo.createAgendamento({
    cliente_nome: "Fernanda Lima",
    cliente_telefone: "5514991112222",
    servico_id: 7, // Manicure mão simples
    inicio: saoPauloLocalToIso("2026-12-16", "10:00"),
    fim: saoPauloLocalToIso("2026-12-16", "11:30"),
    origem: "whatsapp",
  });
  await repo.createAgendamento({
    cliente_nome: "Juliana Rocha",
    cliente_telefone: "5514993334444",
    servico_id: 1, // Alongamento
    inicio: saoPauloLocalToIso("2026-12-17", "14:00"),
    fim: saoPauloLocalToIso("2026-12-17", "16:30"),
    origem: "site",
  });

  // Filtro por telefone da Fernanda
  const resCli = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agendamentos?cliente=5514991112222", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(resCli.status, 200);
  const dataCli = await resCli.json();
  assertEquals(dataCli.agendamentos.length, 2);
  assert(dataCli.agendamentos.every((a: { cliente_telefone: string }) => a.cliente_telefone === "5514991112222"));

  // Filtro por serviço (servico_id = 1 -> Alongamento)
  const resSrv = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agendamentos?servico_id=1", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(resSrv.status, 200);
  const dataSrv = await resSrv.json();
  assertEquals(dataSrv.agendamentos.length, 2);
  assert(dataSrv.agendamentos.every((a: { servico_id: number }) => a.servico_id === 1));
});

Deno.test("19. Sessão: manicure mão 10:00 (90 min) + manicure pé (90 min) cria 2 agendamentos (10:00–11:30 e 11:30–13:00), total R$ 75,00", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  // Remove almoço fixo para 11:30–13:00 ficar totalmente livre
  await repo.updateConfiguracoes({ almoco_ativo: false });

  // Verifica que manicure pé (id 6) é oferecida imediatamente às 11:30 após manicure mão (id 7, 10:00–11:30)
  const proxRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/sessao-proximos?data=2026-12-15&inicio=11:30"),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(proxRes.status, 200);
  const proxData = await proxRes.json();
  const peOption = proxData.servicos.find((s: { id: number }) => s.id === 6);
  assert(peOption, "Manicure pé simples deve ser oferecida às 11:30");
  assertEquals(peOption.horario_inicio, "11:30");
  assertEquals(peOption.horario_fim, "13:00");

  // Cria sessão pela página pública com servico_ids: [7, 6]
  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_ids: [7, 6],
        data: "2026-12-15",
        horario: "10:00",
        cliente_nome: "Patrícia Alves",
        cliente_telefone: "(14) 99777-1111",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const created = await createRes.json();
  assert(Boolean(created.confirmacao.sessao_id), "Sessão deve ter sessao_id preenchido");
  assertEquals(created.confirmacao.horario, "10:00");
  assertEquals(created.confirmacao.horario_fim, "13:00");
  assertEquals(created.confirmacao.duracao_minutos, 180);
  assertEquals(created.confirmacao.preco_centavos, 7500);
  assertEquals(created.confirmacao.preco_formatado, "R$ 75,00");
  assertEquals(created.confirmacao.itens.length, 2);
  assertEquals(created.confirmacao.itens[0].horario, "10:00");
  assertEquals(created.confirmacao.itens[0].horario_fim, "11:30");
  assertEquals(created.confirmacao.itens[1].horario, "11:30");
  assertEquals(created.confirmacao.itens[1].horario_fim, "13:00");

  // Verifica no banco: 2 linhas distintas compartilhando o mesmo sessao_id
  const rows = await repo.listAllAgendamentos({ cliente: "5514997771111" });
  assertEquals(rows.length, 2);
  assertEquals(rows[0].sessao_id, rows[1].sessao_id);
  assert(rows[0].sessao_id !== null);
});

Deno.test("20. Sessão com conflito: se 11:30 já estiver ocupado, segundo procedimento não é oferecido e sessão é recusada", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  await repo.updateConfiguracoes({ almoco_ativo: false });

  // Ocupa 11:30–13:00 com outro agendamento
  await repo.createAgendamento({
    cliente_nome: "Outra Cliente",
    cliente_telefone: "5514996660000",
    servico_id: 6,
    inicio: saoPauloLocalToIso("2026-12-15", "11:30"),
    fim: saoPauloLocalToIso("2026-12-15", "13:00"),
    origem: "site",
  });

  // Consulta procedimentos que cabem às 11:30 -> lista vazia!
  const proxRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/sessao-proximos?data=2026-12-15&inicio=11:30"),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(proxRes.status, 200);
  const proxData = await proxRes.json();
  assertEquals(proxData.servicos.length, 0, "Nenhum serviço pode ser oferecido às 11:30 quando já está ocupado");

  // Tentativa direta de agendar sessão [7, 6] às 10:00 deve falhar com 409 sem gravar nada
  const failRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_ids: [7, 6],
        data: "2026-12-15",
        horario: "10:00",
        cliente_nome: "Patrícia Alves",
        cliente_telefone: "(14) 99777-2222",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(failRes.status, 409);

  const agsPatricia = await repo.listAllAgendamentos({ cliente: "5514997772222" });
  assertEquals(agsPatricia.length, 0, "Não deve gravar agendamento parcial em sessão com conflito");
});

Deno.test("21. Recorrente semanal: toda sexta às 14:00, 4 ocorrências, cria 4 agendamentos nas 4 sextas seguintes", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const cli = await repo.upsertClienteByTelefone("5514995550001", "Luciana Recorrente");

  // Prévia primeiro (sexta = 5, início 2026-12-11 que já é sexta-feira)
  const prevRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/recorrente/previa", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        cliente_id: cli.id,
        servico_id: 7, // Manicure mão simples (90 min)
        dia_semana: 5,
        horario: "14:00",
        frequencia: "semanal",
        data_inicio: "2026-12-11",
        num_ocorrencias: 4,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(prevRes.status, 200);
  const prevData = await prevRes.json();
  assertEquals(prevData.total_livres, 4);
  assertEquals(prevData.total_puladas, 0);

  // Grava a série
  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/recorrente", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        cliente_id: cli.id,
        servico_id: 7,
        dia_semana: 5,
        horario: "14:00",
        frequencia: "semanal",
        data_inicio: "2026-12-11",
        num_ocorrencias: 4,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const created = await createRes.json();
  assertEquals(created.total_criados, 4);
  assert(Boolean(created.serie_id));
  assertEquals(
    created.criados.map((a: { data: string }) => a.data),
    ["2026-12-11", "2026-12-18", "2026-12-25", "2027-01-01"]
  );
});

Deno.test("22. Recorrente quinzenal: sexta sim, sexta não, 3 ocorrências -> cria nas semanas 1, 3 e 5 (não na 2 e 4)", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const cli = await repo.upsertClienteByTelefone("5514995550002", "Marina Quinzenal");

  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/recorrente", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        cliente_id: cli.id,
        servico_id: 3, // Blindagem
        dia_semana: 5,
        horario: "14:00",
        frequencia: "quinzenal",
        data_inicio: "2026-12-11",
        num_ocorrencias: 3,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const created = await createRes.json();
  assertEquals(created.total_criados, 3);
  // Semanas 1 (11/12), 3 (25/12) e 5 (08/01) — pula 18/12 (semana 2) e 01/01 (semana 4)
  assertEquals(
    created.criados.map((a: { data: string }) => a.data),
    ["2026-12-11", "2026-12-25", "2027-01-08"]
  );
});

Deno.test("23. Recorrente com conflito pula data ocupada, avisa motivo e cancelamento da série só cancela futuros", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  const cli = await repo.upsertClienteByTelefone("5514995550003", "Renata Série");

  // Ocupa a 2ª sexta-feira (2026-12-18 às 14:00) com outra cliente
  await repo.createAgendamento({
    cliente_nome: "Cliente Existente",
    cliente_telefone: "5514994440000",
    servico_id: 7,
    inicio: saoPauloLocalToIso("2026-12-18", "14:00"),
    fim: saoPauloLocalToIso("2026-12-18", "15:30"),
    origem: "site",
  });

  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/recorrente", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        cliente_id: cli.id,
        servico_id: 7,
        dia_semana: 5,
        horario: "14:00",
        frequencia: "semanal",
        data_inicio: "2026-12-11",
        num_ocorrencias: 4,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const created = await createRes.json();
  assertEquals(created.total_criados, 3);
  assertEquals(created.total_puladas, 1);
  assertEquals(created.puladas[0].data, "2026-12-18");
  assert(Boolean(created.puladas[0].motivo_pulada));
  assertEquals(
    created.criados.map((a: { data: string }) => a.data),
    ["2026-12-11", "2026-12-25", "2027-01-01"]
  );

  // Marca a 1ª ocorrência (11/12) como concluída e avança o relógio para 2026-12-20
  await repo.updateAgendamento(created.criados[0].id, { status: "concluido" });

  // Cancela a série futura em 2026-12-20 -> deve cancelar 25/12 e 01/01, preservando 11/12 concluído
  const nowDepois = saoPauloLocalToMs("2026-12-20", "10:00");
  const cancelSerieRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/series/${created.serie_id}/cancelar-futuros`, {
      method: "POST",
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => nowDepois }
  );
  assertEquals(cancelSerieRes.status, 200);
  const cancelData = await cancelSerieRes.json();
  assertEquals(cancelData.cancelados, 2);

  const agsRenata = await repo.listAllAgendamentos({ cliente: "5514995550003" });
  const oc1 = agsRenata.find((a) => a.id === created.criados[0].id)!;
  const oc2 = agsRenata.find((a) => a.id === created.criados[1].id)!;
  const oc3 = agsRenata.find((a) => a.id === created.criados[2].id)!;
  assertEquals(oc1.status, "concluido", "Ocorrência já realizada não pode ser cancelada");
  assertEquals(oc2.status, "cancelado");
  assertEquals(oc3.status, "cancelado");
});

Deno.test("24. Override da admin: grava em horário bloqueado com override_bloqueio=true após confirmação; site e WhatsApp continuam recusados", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Cria bloqueio terça 15/12 das 14:00 às 17:00
  await repo.createBloqueio({
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "17:00"),
    motivo: "folga da tarde",
  });

  // 1) Página pública tenta agendar às 14:00 -> RECUSADO (409)
  const pubRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_id: 7,
        data: "2026-12-15",
        horario: "14:00",
        cliente_nome: "Cliente Site",
        cliente_telefone: "(14) 99123-0001",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(pubRes.status, 409, "Página pública não pode agendar em horário bloqueado");

  // 2) WhatsApp tenta agendar às 14:00 -> RECUSADO pela ferramenta (disponivel: false)
  await repo.updateClienteNomeConversa("5514991230002", "Cliente WhatsApp");
  await repo.appendMensagemConversa("5514991230002", {
    role: "assistant",
    text: "Resumo: Manicure mão simples terça, 15/12 às 14:00 (R$ 35,00). Confirma?",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });
  let waToolResp: Record<string, unknown> | undefined;
  await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5514991230002",
    clienteNome: "",
    userText: "sim, pode confirmar 15/12 às 14h",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find(
        (p: Record<string, unknown>) => p.functionResponse
      )?.functionResponse?.response;
      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_id: 7, data: "2026-12-15", horario: "14:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }
      waToolResp = fnResp;
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: "Esse horário está indisponível. Quer ver outro horário?" }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });
  assertEquals(waToolResp?.sucesso, false, "WhatsApp não pode agendar em horário bloqueado");
  assertEquals(waToolResp?.disponivel, false);

  // 3) Admin tenta agendar SEM confirmação de override -> 409 com requer_confirmacao_override: true
  const adminFirstRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agendamentos", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        servico_id: 7,
        data: "2026-12-15",
        horario: "14:00",
        cliente_nome: "Cliente VIP",
        cliente_telefone: "(14) 99123-0003",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(adminFirstRes.status, 409);
  const firstJson = await adminFirstRes.json();
  assertEquals(firstJson.requer_confirmacao_override, true);
  assert(firstJson.erro.toLowerCase().includes("bloqueado"));

  // 4) Admin confirma override -> 201 com override_bloqueio = true
  const adminConfirmRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agendamentos", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        servico_id: 7,
        data: "2026-12-15",
        horario: "14:00",
        cliente_nome: "Cliente VIP",
        cliente_telefone: "(14) 99123-0003",
        override_bloqueio: true,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(adminConfirmRes.status, 201);
  const confirmJson = await adminConfirmRes.json();
  assertEquals(confirmJson.override_bloqueio, true);
  assertEquals(confirmJson.agendamento.override_bloqueio, true);
});

Deno.test("25. Override com conflito: horário que já tem outro agendamento é recusado mesmo para a administradora com override_bloqueio=true", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.createAgendamento({
    cliente_nome: "Primeira Cliente",
    cliente_telefone: "5514998880001",
    servico_id: 7, // 14:00–15:30
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "15:30"),
    origem: "site",
  });

  // Admin tenta forçar agendamento no mesmo horário mesmo passando override_bloqueio: true -> DEVE SER RECUSADO (409)
  const conflictRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agendamentos", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        servico_id: 7,
        data: "2026-12-15",
        horario: "14:30",
        cliente_nome: "Segunda Cliente",
        cliente_telefone: "5514998880002",
        override_bloqueio: true,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(conflictRes.status, 409, "Conflito com outro agendamento deve ser recusado mesmo para admin");
  const json = await conflictRes.json();
  assertEquals(json.conflito_agendamento, true);
  assert(!json.requer_confirmacao_override, "Conflito de agendamento não oferece override");

  const todos = await repo.listAllAgendamentos();
  assertEquals(todos.length, 1, "Apenas o agendamento original deve existir");
});

Deno.test("26. Sessão pelo WhatsApp: cliente pede manicure mão e pé juntos -> confirma resumo -> cria 2 agendamentos encadeados com mesmo sessao_id", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();
  await repo.updateConfiguracoes({ almoco_ativo: false });
  await repo.updateClienteNomeConversa("5514991119999", "Fernanda");

  // Passo 1: assistente apresentou o resumo completo da sessão (10:00–13:00, R$ 75,00)
  await repo.appendMensagemConversa("5514991119999", {
    role: "user",
    text: "quero fazer manicure mão e pé dia 15/12 às 10h",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });
  await repo.appendMensagemConversa("5514991119999", {
    role: "assistant",
    text: "Resumo: Manicure mão simples (10:00–11:30) + Manicure pé simples (11:30–13:00), total R$ 75,00 para terça, 15/12 às 10:00, no nome de Fernanda. Posso confirmar?",
    ts: new Date(FIXED_NOW_MS).toISOString(),
  });

  // Passo 2: cliente confirma com "sim"
  const res = await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5514991119999",
    clienteNome: "",
    userText: "sim, pode confirmar",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find(
        (p: Record<string, unknown>) => p.functionResponse
      )?.functionResponse?.response;

      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "criar_agendamento",
                    args: { servico_ids: [7, 6], data: "2026-12-15", horario: "10:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: String(fnResp.mensagem_confirmacao) }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });

  assert(res.replyText?.includes("10:00"), "Confirmação deve mencionar início 10:00");
  assert(res.replyText?.includes("13:00"), "Confirmação deve mencionar término 13:00");
  assert(res.replyText?.includes("75,00"), "Confirmação deve mencionar preço total R$ 75,00");

  const ags = await repo.listAgendamentosPorTelefone("5514991119999");
  assertEquals(ags.length, 2);
  assert(ags[0].sessao_id !== null && ags[0].sessao_id === ags[1].sessao_id);
});

Deno.test("27. Total gasto soma agendamentos confirmados + concluídos (mesmo futuros), último atendimento fica null se nenhum foi concluído", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // 2 agendamentos FUTUROS confirmados (como os 41 reais do banco):
  // Esmaltação em gel (R$ 70,00 = 7000) + Manutenção (R$ 110,00 = 11000) => total R$ 180,00 (18000)
  await repo.createAgendamento({
    cliente_nome: "Érica Rodrigues",
    cliente_telefone: "5516996038420",
    servico_id: 5, // Esmaltação em gel 7000
    inicio: saoPauloLocalToIso("2026-12-11", "09:30"),
    fim: saoPauloLocalToIso("2026-12-11", "11:00"),
    status: "confirmado",
    origem: "site",
  });
  await repo.createAgendamento({
    cliente_nome: "Érica Rodrigues",
    cliente_telefone: "5516996038420",
    servico_id: 2, // Manutenção de alongamento 11000
    inicio: saoPauloLocalToIso("2026-12-22", "14:00"),
    fim: saoPauloLocalToIso("2026-12-22", "16:00"),
    status: "confirmado",
    origem: "site",
  });
  // Um agendamento cancelado NÃO entra no total gasto nem no total de atendimentos
  await repo.createAgendamento({
    cliente_nome: "Érica Rodrigues",
    cliente_telefone: "5516996038420",
    servico_id: 1, // Alongamento 17000 (cancelado)
    inicio: saoPauloLocalToIso("2026-12-23", "14:00"),
    fim: saoPauloLocalToIso("2026-12-23", "16:30"),
    status: "cancelado",
    origem: "site",
  });

  const res = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/clientes?busca=Érica", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(res.status, 200);
  const data = await res.json();
  assertEquals(data.clientes.length, 1);
  assertEquals(data.clientes[0].total_atendimentos, 2);
  assertEquals(data.clientes[0].total_gasto_centavos, 18000);
  assertEquals(data.clientes[0].total_gasto_formatado, "R$ 180,00");
  assertEquals(data.clientes[0].ultimo_atendimento, null);
  assertEquals(data.clientes[0].ultimo_atendimento_br, null);
  assert(Boolean(data.clientes[0].proximo_agendamento_br));
});

Deno.test("28. Agenda mensal (/api/admin/agenda-mes) retorna marcações de agendamentos, receita prevista e bloqueios por dia", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.createAgendamento({
    cliente_nome: "Karina",
    cliente_telefone: "5514981229555",
    servico_id: 3, // Blindagem R$ 90,00
    inicio: saoPauloLocalToIso("2026-12-11", "09:00"),
    fim: saoPauloLocalToIso("2026-12-11", "10:30"),
    origem: "site",
  });
  await repo.createAgendamento({
    cliente_nome: "Érica",
    cliente_telefone: "5516996038420",
    servico_id: 5, // Esmaltação R$ 70,00
    inicio: saoPauloLocalToIso("2026-12-11", "10:30"),
    fim: saoPauloLocalToIso("2026-12-11", "12:00"),
    origem: "site",
  });
  await repo.createBloqueio({
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "16:00"),
    motivo: "compromisso",
  });

  const res = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agenda-mes?ano=2026&mes=12", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(res.status, 200);
  const data = await res.json();
  assertEquals(data.dias["2026-12-11"].total_agendamentos, 2);
  assertEquals(data.dias["2026-12-11"].receita_centavos, 16000);
  assertEquals(data.dias["2026-12-11"].tem_bloqueio, false);
  assertEquals(data.dias["2026-12-15"].tem_bloqueio, true);
  assertEquals(data.dias["2026-12-15"].total_agendamentos, 0);

  // Regressão: /api/admin/agenda em modo=dia NÃO pode vazar agendamentos do dia seguinte
  await repo.createAgendamento({
    cliente_nome: "Dia Seguinte",
    cliente_telefone: "5514999998888",
    servico_id: 1,
    inicio: saoPauloLocalToIso("2026-12-12", "10:00"),
    fim: saoPauloLocalToIso("2026-12-12", "12:30"),
    origem: "site",
  });
  const diaRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agenda?data=2026-12-11&modo=dia", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(diaRes.status, 200);
  const diaData = await diaRes.json();
  assertEquals(diaData.agendamentos.length, 2, "Agenda do dia 11/12 não pode incluir agendamentos do dia 12/12");
});

Deno.test("29. Ficha do cliente: anotações, data de nascimento e bloquear cliente (impede novo agendamento online)", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  const cli = await repo.upsertClienteByTelefone("5514998881234", "Juliana Teste");

  const patchRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/clientes/${cli.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        data_nascimento: "1995-05-20",
        anotacoes: "Prefere formato amendoado.",
        bloqueado: true,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(patchRes.status, 200);
  const patched = await patchRes.json();
  assertEquals(patched.cliente.data_nascimento, "1995-05-20");
  assertEquals(patched.cliente.anotacoes, "Prefere formato amendoado.");
  assertEquals(patched.cliente.bloqueado, true);

  // Cliente bloqueada não consegue agendar pela página pública
  const pubRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_id: 7,
        data: "2026-12-15",
        horario: "14:00",
        cliente_nome: "Juliana Teste",
        cliente_telefone: "(14) 99888-1234",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(pubRes.status, 403, "Cliente bloqueada não pode fazer novo agendamento online");
});




Deno.test("30. Painel (só visual): menu lateral com as 6 seções na ordem e aviso de IA pausada somente dentro de Assistente WhatsApp", async () => {
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const html = new TextDecoder().decode(await readFileBytes("./public/admin.html"));

  // Menu lateral com as mesmas 6 seções, na mesma ordem de antes
  const navStart = html.indexOf('<nav class="sidebar-nav">');
  const navEnd = html.indexOf("</nav>", navStart);
  assert(navStart > -1 && navEnd > navStart, "Menu lateral (sidebar-nav) deve existir");
  const navHtml = html.slice(navStart, navEnd);
  const tabs = [...navHtml.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]);
  assertEquals(tabs, [
    "tab-agenda",
    "tab-todos",
    "tab-clientes",
    "tab-bloqueios",
    "tab-servicos",
    "tab-financeiro",
    "tab-assistente",
  ]);
  assert(!html.includes("tabs-nav"), "Abas do topo antigas não devem existir mais");

  // "Ver página pública" e "Sair" continuam no painel
  assert(html.includes("Ver página pública"));
  assert(html.includes('id="btn-logout"'));

  // Ambas as notificações de IA (#ai-global-bar e #paused-clients-alert) ficam SOMENTE dentro da seção Assistente WhatsApp
  const assistStart = html.indexOf('<section id="tab-assistente"');
  const assistEnd = html.indexOf("</section>", assistStart);

  const aiGlobalIdx = html.indexOf('id="ai-global-bar"');
  assert(aiGlobalIdx > -1, "Barra de status geral da IA deve existir");
  assertEquals(
    html.indexOf('id="ai-global-bar"', aiGlobalIdx + 1),
    -1,
    "Barra de status geral da IA não pode estar duplicada"
  );
  assert(
    aiGlobalIdx > assistStart && aiGlobalIdx < assistEnd,
    "Barra 'Assistente IA ativa no WhatsApp' deve estar SOMENTE dentro da seção Assistente WhatsApp"
  );
  assert(html.includes('id="btn-toggle-global-ai"'));
  assert(html.includes("Pausar IA Geral"));

  const alertIdx = html.indexOf('id="paused-clients-alert"');
  assert(alertIdx > -1, "Aviso de clientes com IA pausada deve existir");
  assertEquals(
    html.indexOf('id="paused-clients-alert"', alertIdx + 1),
    -1,
    "Aviso não pode estar duplicado"
  );
  assert(
    alertIdx > assistStart && alertIdx < assistEnd,
    "Aviso de IA pausada deve estar SOMENTE dentro da seção Assistente WhatsApp"
  );

  // Botões da lista de IA pausada continuam existindo (criados pelo painel)
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));
  assert(adminJs.includes('"Abrir WhatsApp"') && adminJs.includes('"Reativar IA"'));
});

Deno.test("31. Visual e Clientes enxuto: calendário full-width no desktop, header mobile compacto, botão Ocultar separado e lista de Clientes limpa", async () => {
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const html = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const css = new TextDecoder().decode(await readFileBytes("./public/styles.css"));
  const js = new TextDecoder().decode(await readFileBytes("./public/admin.js"));

  // 1.1 Desktop full-width
  assert(
    css.includes("body.is-logged .container.wide") && css.includes("max-width: none"),
    "Conteúdo/calendário no desktop deve ocupar toda a largura disponível"
  );
  // 1.2 Header compacto no mobile (esconde .brand-badge)
  assert(
    css.includes("body.is-logged .brand-header .brand-badge") && css.includes("display: none"),
    "Header mobile deve esconder o rótulo grande ADMINISTRAÇÃO"
  );
  // 1.3 Botão Ocultar na linha do título do dia, separado de .day-kpi-row
  const titleRowStart = html.indexOf('class="agenda-day-title-row"');
  const kpiRowStart = html.indexOf('class="day-kpi-row"');
  const btnOcultarIdx = html.indexOf('id="btn-toggle-revenue"');
  assert(
    btnOcultarIdx > titleRowStart && btnOcultarIdx < kpiRowStart,
    "Botão Ocultar deve ficar na linha do título do dia e fora de .day-kpi-row"
  );

  // 2. Lista de clientes enxuta (sem .client-metrics na lista; totais só na ficha)
  const loadCliStart = js.indexOf("async function loadClientes(");
  const openFichaStart = js.indexOf("async function openClienteFicha(");
  const loadCliBody = js.slice(loadCliStart, openFichaStart);
  assert(!loadCliBody.includes("Total gasto:"), "Lista de clientes não deve exibir Total gasto");
  assert(!loadCliBody.includes("Atendimentos:"), "Lista de clientes não deve exibir Atendimentos");
  assert(!loadCliBody.includes("Último:"), "Lista de clientes não deve exibir Último");
  assert(loadCliBody.includes("Abrir ficha"), "Lista de clientes deve manter botão Abrir ficha");
});

Deno.test("32. Concluir com pagamento (Pix R$ 90,00) + Financeiro (despesa R$ 50,00 -> saldo R$ 40,00) sem duplicar nem apagar agendamentos", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // 1) Cria agendamento Confirmado de Blindagem (R$ 90,00)
  const ag = await repo.createAgendamento({
    cliente_nome: "Flávia Cardoso",
    cliente_telefone: "5514991711935",
    servico_id: 3, // Blindagem R$ 90,00
    inicio: saoPauloLocalToIso("2026-12-12", "08:00"),
    fim: saoPauloLocalToIso("2026-12-12", "09:30"),
    status: "confirmado",
    origem: "site",
  });

  // 2) Conclui registrando pagamento Pix R$ 90,00
  const pagRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/agendamentos/${ag.id}/pagamento`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        forma_pagamento: "Pix",
        valor_pago_centavos: 9000,
        observacao: "Pago na hora",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(pagRes.status, 200);
  const pagData = await pagRes.json();
  assertEquals(pagData.agendamento.status, "concluido");
  assertEquals(pagData.agendamento.forma_pagamento, "Pix");
  assertEquals(pagData.agendamento.valor_pago_centavos, 9000);
  assertEquals(pagData.lancamento.tipo, "receita");
  assertEquals(pagData.lancamento.valor_centavos, 9000);

  // Editar pagamento do mesmo agendamento NÃO cria segundo lançamento
  const editPagRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/agendamentos/${ag.id}/pagamento`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        forma_pagamento: "Pix",
        valor_pago_centavos: 9000,
        observacao: "Editado",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(editPagRes.status, 200);

  // 3) Cadastra despesa manual de R$ 50,00 ("Comissão semanal")
  const despRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/financeiro", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        tipo: "despesa",
        descricao: "Comissão semanal",
        valor_centavos: 5000,
        data: "2026-12-12",
        pago: true,
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(despRes.status, 201);
  const despData = await despRes.json();

  // 4) Consulta Financeiro do mês: 1 receita R$ 90 + 1 despesa R$ 50 => saldo R$ 40,00
  const finRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/financeiro?data_inicio=2026-12-01&data_fim=2026-12-31", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(finRes.status, 200);
  const finData = await finRes.json();
  assertEquals(finData.lancamentos.length, 2, "Deve haver exatamente 1 entrada do agendamento + 1 despesa manual");
  assertEquals(finData.total_receitas_centavos, 9000);
  assertEquals(finData.total_despesas_centavos, 5000);
  assertEquals(finData.saldo_centavos, 4000);
  assertEquals(finData.saldo_formatado, "R$ 40,00");

  // 5) Excluir lançamento manual não apaga o agendamento
  const delRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/financeiro/${despData.lancamento.id}`, {
      method: "DELETE",
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(delRes.status, 200);
  assertEquals((await repo.listAllAgendamentos()).length, 1, "Excluir lançamento manual não pode apagar agendamento");
});

Deno.test("33. Agendamento concluído SEM pagamento não cria lançamento no financeiro até registrar pagamento", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Agendamento já concluído sem pagamento (como os anteriores à atualização)
  const agSemPag = await repo.createAgendamento({
    cliente_nome: "Cliente Legado",
    cliente_telefone: "5514990001111",
    servico_id: 3, // R$ 90,00
    inicio: saoPauloLocalToIso("2026-12-12", "10:00"),
    fim: saoPauloLocalToIso("2026-12-12", "11:30"),
    status: "concluido",
    origem: "site",
  });

  // Antes de registrar pagamento: financeiro vazio
  const finAntes = await (
    await handleApiRequest(
      new Request("https://espaco-romero.pages.dev/api/admin/financeiro?data_inicio=2026-12-01&data_fim=2026-12-31", {
        headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
      }),
      { env, repo, nowMs: () => FIXED_NOW_MS }
    )
  ).json();
  assertEquals(finAntes.lancamentos.length, 0);
  assertEquals(finAntes.total_receitas_centavos, 0);

  // Depois de registrar pagamento (Dinheiro R$ 85,00 com desconto): cria 1 entrada de R$ 85,00
  const pagRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/agendamentos/${agSemPag.id}/pagamento`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        forma_pagamento: "Dinheiro",
        valor_pago_centavos: 8500,
        observacao: "Desconto de R$ 5",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(pagRes.status, 200);

  const finDepois = await (
    await handleApiRequest(
      new Request("https://espaco-romero.pages.dev/api/admin/financeiro?data_inicio=2026-12-01&data_fim=2026-12-31", {
        headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
      }),
      { env, repo, nowMs: () => FIXED_NOW_MS }
    )
  ).json();
  assertEquals(finDepois.lancamentos.length, 1);
  assertEquals(finDepois.total_receitas_centavos, 8500);
  assertEquals(finDepois.lancamentos[0].forma_pagamento, "Dinheiro");
});

Deno.test("34. Recorrente dentro de Novo Agendamento: sem botão '+ Recorrente' solto, toggle desligado por padrão e integridade de IDs no painel", async () => {
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));

  // Não existe mais botão "+ Recorrente" solto na Agenda, em Todos os agendamentos ou em Clientes
  assert(!adminHtml.includes("btn-new-recurring"), "Agenda não deve ter botão + Recorrente solto");
  assert(!adminHtml.includes("btn-todos-new-recurring"), "Todos os agendamentos não deve ter botão + Recorrente solto");
  assert(!adminHtml.includes("btn-clientes-recorrente"), "Clientes não deve ter botão + Recorrente solto");
  assert(!adminHtml.includes(">+ Recorrente<"), "Não deve existir texto '+ Recorrente' solto no HTML");

  // Dentro de #modal-agendamento existe o toggle "Agendamento recorrente" desligado por padrão
  const modalAgStart = adminHtml.indexOf('id="modal-agendamento"');
  const modalCliStart = adminHtml.indexOf('id="modal-cliente"');
  assert(modalAgStart > 0 && modalCliStart > modalAgStart);
  const modalAgHtml = adminHtml.slice(modalAgStart, modalCliStart);

  assert(
    modalAgHtml.includes('id="ag-recorrente-ativo"') &&
      modalAgHtml.includes("Agendamento recorrente"),
    "Modal Novo Agendamento deve ter a opção 'Agendamento recorrente'"
  );
  assert(
    !modalAgHtml.includes('id="ag-recorrente-ativo" checked'),
    "Opção 'Agendamento recorrente' deve vir desligada por padrão"
  );
  assert(
    modalAgHtml.includes('id="ag-recorrente-fields" class="ag-rec-fields hidden"'),
    "Campos de recorrência devem iniciar ocultos até ligar o toggle"
  );
  assert(
    modalAgHtml.includes('id="ag-rec-frequencia"') &&
      modalAgHtml.includes('id="ag-rec-dia-semana"') &&
      modalAgHtml.includes('id="ag-rec-num-ocorrencias"') &&
      modalAgHtml.includes('id="ag-rec-data-fim"') &&
      modalAgHtml.includes('id="btn-ag-rec-previa"'),
    "Campos de frequência, dia da semana, repetições, data final e prévia devem existir dentro do modal"
  );

  // Integridade: todos os IDs usados com getElementById em admin.js existem em admin.html
  const htmlIds = new Set([...adminHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const jsIds = [...adminJs.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]);
  const missing = [...new Set(jsIds.filter((id) => !htmlIds.has(id)))];
  assertEquals(missing, [], `IDs referenciados em admin.js ausentes em admin.html: ${missing.join(", ")}`);
});

Deno.test("35. Recorrência semanal pelo formulário unificado (nome + telefone) cria série normalmente", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  const payload = {
    cliente_nome: "Juliana Recorrente",
    cliente_telefone: "5514998887766",
    servico_id: 7, // Manicure mão simples (90 min)
    dia_semana: 5, // Sexta-feira
    horario: "10:00",
    frequencia: "semanal",
    data_inicio: "2026-12-11",
    num_ocorrencias: 4,
    override_bloqueio: false,
  };

  // 1) Prévia
  const prevRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/recorrente/previa", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify(payload),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(prevRes.status, 200);
  const prevData = await prevRes.json();
  assertEquals(prevData.total_livres, 4);
  assertEquals(prevData.total_puladas, 0);

  // 2) Criação da série
  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/recorrente", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify(payload),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const createData = await createRes.json();
  assertEquals(createData.total_criados, 4);
  assert(Boolean(createData.serie_id), "Deve retornar serie_id");

  const todos = await repo.listAllAgendamentos();
  assertEquals(todos.length, 4);
  assert(todos.every((a) => a.serie_id === createData.serie_id));
});

Deno.test("36. Financeiro no estilo Tua Agenda: datas dd/mm/aaaa, resumo por forma, lista compacta e totais fixos visíveis", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Cadastra 1 despesa paga em Cartão de crédito (R$ 1.100,00) e 1 receita paga em Pix (R$ 600,00)
  const r1 = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/financeiro", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        tipo: "despesa",
        descricao: "Claude IA",
        valor_centavos: 110000,
        data: "2026-12-11",
        pago: true,
        forma_pagamento: "Cartão de crédito",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(r1.status, 201);

  const r2 = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/financeiro", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        tipo: "receita",
        descricao: "Pagamento 13º",
        valor_centavos: 60000,
        data: "2026-12-11",
        pago: true,
        forma_pagamento: "Pix",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(r2.status, 201);

  // Consulta período 01/12/2026 a 31/12/2026
  const finRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/financeiro?data_inicio=2026-12-01&data_fim=2026-12-31", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(finRes.status, 200);
  const finData = await finRes.json();
  assertEquals(finData.lancamentos.length, 2);
  assertEquals(finData.total_receitas_centavos, 60000);
  assertEquals(finData.total_despesas_centavos, 110000);
  assertEquals(finData.saldo_centavos, -50000);
  for (const l of finData.lancamentos) {
    assert(/^\d{2}\/\d{2}\/\d{4}$/.test(l.data_br), `Data deve estar em dd/mm/aaaa, veio ${l.data_br}`);
    assert(Boolean(l.descricao && l.valor_formatado && l.tipo && l.forma_pagamento));
    assertEquals(l.pago, true);
  }

  // Verifica HTML/CSS/JS do Financeiro: inputs dd/mm/aaaa (não type="date"), resumo por forma, lista compacta e totais fixos
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));
  const stylesCss = new TextDecoder().decode(await readFileBytes("./public/styles.css"));

  const finSectionStart = adminHtml.indexOf('id="tab-financeiro"');
  const assistSectionStart = adminHtml.indexOf('id="tab-assistente"');
  assert(finSectionStart > 0 && assistSectionStart > finSectionStart);
  const finHtml = adminHtml.slice(finSectionStart, assistSectionStart);

  assert(
    !finHtml.includes('type="date"'),
    "Período do Financeiro não deve usar input type='date' (evita mm/dd/aaaa em navegadores EN)"
  );
  assert(
    !finHtml.includes('id="fin-data-inicio"') &&
      !finHtml.includes('id="fin-data-fim"') &&
      !finHtml.includes('id="btn-fin-mes-atual"') &&
      !finHtml.includes('id="form-filtro-financeiro"') &&
      !finHtml.includes('id="fin-periodo-banner"') &&
      !finHtml.includes(">Filtrar<") &&
      finHtml.includes('id="fin-periodo-presets"'),
    "Financeiro deve ter só o seletor Dia/Semana/Mês/Ano (sem campos De/Até, Filtrar, Mês atual e faixa de período)"
  );
  assert(
    finHtml.includes('id="fin-resumo-cards"') &&
      finHtml.includes('id="fin-card-entrada"') &&
      finHtml.includes('id="fin-card-aguardando"') &&
      finHtml.includes('id="fin-card-saidas"') &&
      !finHtml.includes('id="fin-resumo-formas"'),
    "Topo do Financeiro deve mostrar os 3 cards: Entrada, Aguardando e Saídas (e não mais um card por forma de pagamento)"
  );
  assert(
    !finHtml.includes('id="fin-totals-bar"') &&
      !finHtml.includes("fin-totals-sticky") &&
      !finHtml.includes('id="fin-saldo"') &&
      !finHtml.includes('id="fin-total-receitas"'),
    "Barra fixa Receitas/Despesas/Saldo deve ter sido removida (só Entrada/Aguardando/Saídas)"
  );
  assert(
    adminJs.includes("renderFinanceiroTrioCards") &&
      adminJs.includes("openFinanceiroDetalheModal") &&
      adminJs.includes("parseDateBRToYMD") &&
      adminJs.includes("fin-item-compact") &&
      adminJs.includes('setAttribute("aria-label", "Editar")') &&
      adminJs.includes('setAttribute("aria-label", "Excluir")'),
    "admin.js deve renderizar os 3 cards do resumo, pop-up detalhado, itens compactos com Editar/Excluir e datas dd/mm/aaaa"
  );
  assert(
    stylesCss.includes(".fin-trio-grid") &&
      stylesCss.includes("grid-template-columns: repeat(3, 1fr)"),
    "CSS deve manter os 3 cards Entrada/Aguardando/Saídas lado a lado"
  );
});

Deno.test("37. Navegação do calendário organizada (Dia|Semana, setas+data, Hoje integrados) e datas sempre em dd/mm/aaaa", async () => {
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));
  const stylesCss = new TextDecoder().decode(await readFileBytes("./public/styles.css"));

  // Controles do calendário agrupados em controle segmentado + stepper de data + Hoje
  assert(
    adminHtml.includes('class="cal-segmented"') &&
      adminHtml.includes('id="btn-modo-dia" class="cal-seg-btn active"') &&
      adminHtml.includes('id="btn-modo-semana" class="cal-seg-btn"'),
    "Dia e Semana devem formar um controle segmentado único"
  );
  assert(
    adminHtml.includes('class="cal-date-stepper"') &&
      adminHtml.includes('id="btn-prev-date"') &&
      adminHtml.includes('id="agenda-date"') &&
      adminHtml.includes('id="btn-next-date"') &&
      adminHtml.includes('id="btn-today" class="cal-pill-btn cal-today-btn"'),
    "Setas, data e Hoje devem ficar integrados no mesmo grupo de controles"
  );
  assert(
    stylesCss.includes(".calendar-controls") && stylesCss.includes("flex-wrap: nowrap"),
    "Controles do calendário não devem quebrar 'Hoje' sozinho em outra linha"
  );

  // Nenhum <input type="date"> no painel (evita mm/dd/aaaa em navegadores EN)
  assert(
    !adminHtml.includes('type="date"'),
    "Todos os campos de data do painel devem usar dd/mm/aaaa, sem input type='date' nativo"
  );
  assert(
    adminJs.includes('formatDateBRFromYMD(state.dataRef)') &&
      adminJs.includes('applyAgendaDateInput'),
    "Campo de data do calendário deve exibir e interpretar dd/mm/aaaa (ex: 22/12/2026)"
  );
});

Deno.test("38. Financeiro: pop-up detalhado por forma de pagamento em Entrada, Aguardando e Saídas", async () => {
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));

  assert(
    adminHtml.includes('id="modal-fin-detalhe"') &&
      adminHtml.includes('id="btn-close-fin-detalhe"') &&
      adminHtml.includes('id="fin-detalhe-lista"'),
    "Deve existir modal de detalhamento do resumo financeiro com botão Fechar"
  );
  for (const forma of [
    "Pix",
    "Dinheiro",
    "Cartão de crédito",
    "Cartão de débito",
    "Transferência",
    "Sem pagamento",
  ]) {
    assert(
      adminJs.includes(`"${forma}"`),
      `Pop-up de detalhamento deve distinguir a forma '${forma}'`
    );
  }
  assert(
    adminJs.includes("filterLancamentosPorGrupo") &&
      adminJs.includes('grupo === "entrada"') &&
      adminJs.includes('grupo === "aguardando"') &&
      adminJs.includes('grupo === "saidas"'),
    "Deve separar corretamente Entrada (receitas pagas), Aguardando (receitas não pagas) e Saídas (despesas)"
  );
});

Deno.test("39. Telefone no padrão brasileiro sem código 55 e link WhatsApp preservando número completo", async () => {
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));

  // Extrai e executa formatPhoneBR e whatsappDigits diretamente do admin.js
  const fnPhoneMatch = adminJs.match(/function formatPhoneBR\(raw\) \{[\s\S]*?\n\}/);
  const fnWaMatch = adminJs.match(/function whatsappDigits\(raw\) \{[\s\S]*?\n\}/);
  assert(fnPhoneMatch && fnWaMatch, "Funções formatPhoneBR e whatsappDigits devem existir em admin.js");

  const formatPhoneBR = new Function(`${fnPhoneMatch[0]}; return formatPhoneBR;`)() as (v: string) => string;
  const whatsappDigits = new Function(`${fnWaMatch[0]}; return whatsappDigits;`)() as (v: string) => string;

  assertEquals(formatPhoneBR("5514976043306"), "(14) 97604-3306");
  assertEquals(formatPhoneBR("5514991636241"), "(14) 99163-6241");
  assertEquals(formatPhoneBR("551434331234"), "(14) 3433-1234");
  assertEquals(formatPhoneBR("14991636241"), "(14) 99163-6241");
  assertEquals(whatsappDigits("5514991636241"), "5514991636241");
  assertEquals(whatsappDigits("14991636241"), "5514991636241");

  // Verifica que Agenda/Todos, Clientes e Ficha usam formatPhoneBR na exibição e whatsappDigits no link
  assert(adminJs.includes("telText.textContent = formatPhoneBR(ag.cliente_telefone)"));
  assert(adminJs.includes("`Telefone: ${formatPhoneBR(c.telefone)}`"));
  assert(adminJs.includes("`https://wa.me/${whatsappDigits(ag.cliente_telefone)}`"));
  assert(adminJs.includes("`https://wa.me/${whatsappDigits(c.telefone)}`"));
});

Deno.test("40. Duração adaptável por agendamento: Blindagem (padrão 1h30) com 1h libera 30 min antes na agenda e no WhatsApp sem mudar o catálogo", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // 1) Cria agendamento de Blindagem (servico_id=3, padrão 90 min / 1h30) às 09:00 com duração editada para 60 min (1h)
  const createRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/agendamentos", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({
        cliente_nome: "Karina Labriola",
        cliente_telefone: "5514981229555",
        servico_id: 3, // Blindagem (padrão 90 min)
        duracao_minutos: 60, // 1h apenas neste atendimento
        data: "2026-12-16", // Quarta-feira
        horario: "09:00",
      }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(createRes.status, 201);
  const createdData = await createRes.json();
  assertEquals(createdData.agendamento.horario, "09:00");
  assertEquals(createdData.agendamento.horario_fim, "10:00");
  assertEquals(createdData.agendamento.duracao_atendimento_minutos, 60);
  assertEquals(createdData.agendamento.duracao_atendimento_formatada, "1h");

  // O catálogo de serviços NÃO muda: Blindagem continua com 90 min (1h30)
  const srvCatalogo = await repo.getServicoById(3);
  assertEquals(srvCatalogo?.duracao_minutos, 90);

  // 2) Página pública / agenda libera o horário das 10:00 (30 min mais cedo do que 10:30)
  const slotsRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/public/slots?servico_id=7&data=2026-12-16"),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(slotsRes.status, 200);
  const slotsData = await slotsRes.json();
  const horariosLivres = (slotsData.slots as Array<{ horario: string }>).map((s) => s.horario);
  assert(
    horariosLivres.includes("10:00"),
    `Horário 10:00 deveria estar livre após Blindagem de 1h (09:00–10:00), livres: ${horariosLivres.join(", ")}`
  );
  assert(!horariosLivres.includes("09:30"), "09:30 deve continuar ocupado até 10:00");

  // 3) Assistente do WhatsApp também respeita a duração editada (vê 10:00 como livre!)
  let toolRespDisp: Record<string, unknown> | null = null;
  await processIncomingWhatsAppTurn({
    env,
    repo,
    telefone: "5514991112233",
    clienteNome: "Paula",
    userText: "tem horário pra manicure mão dia 16/12 às 10h?",
    nowMs: FIXED_NOW_MS,
    fetchImpl: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}"));
      const last = reqBody.contents[reqBody.contents.length - 1];
      const fnResp = last.parts?.find(
        (p: Record<string, unknown>) => p.functionResponse
      )?.functionResponse?.response;

      if (!fnResp) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    name: "consultar_disponibilidade",
                    args: { servico_id: 7, data: "2026-12-16", horario_desejado: "10:00" },
                  },
                }],
              },
            }],
          }),
          { status: 200 }
        );
      }
      toolRespDisp = fnResp;
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: "Sim, tenho 10:00 livre no dia 16/12!" }],
            },
          }],
        }),
        { status: 200 }
      );
    },
  });
  assertEquals(toolRespDisp?.["horario_desejado_livre"], true, "Assistente WhatsApp deve enxergar 10:00 livre");

  // 4) Editar duração do agendamento para 75 min (1h15) via PATCH bloqueia até 10:15, e editar só nome preserva 1h15
  const patchDurRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/agendamentos/${createdData.agendamento.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({ duracao_minutos: 75 }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(patchDurRes.status, 200);
  const patchDurData = await patchDurRes.json();
  assertEquals(patchDurData.agendamento.horario_fim, "10:15");
  assertEquals(patchDurData.agendamento.duracao_atendimento_minutos, 75);

  const patchNomeRes = await handleApiRequest(
    new Request(`https://espaco-romero.pages.dev/api/admin/agendamentos/${createdData.agendamento.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Password": env.ADMIN_PASSWORD!,
      },
      body: JSON.stringify({ cliente_nome: "Karina Labriola Editada", horario: "09:00" }),
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(patchNomeRes.status, 200);
  const patchNomeData = await patchNomeRes.json();
  assertEquals(
    patchNomeData.agendamento.horario_fim,
    "10:15",
    "Editar horário/cliente sem trocar serviço deve preservar a duração adaptada de 1h15"
  );
});

Deno.test("41. Busca de clientes por prefixo (sem acento/case) e por dígitos do telefone + lista suspensa no painel", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.upsertClienteByTelefone("5514991000001", "Adriana Bezerra");
  await repo.upsertClienteByTelefone("5514991000002", "Adrielly Silva");
  await repo.upsertClienteByTelefone("5514991000003", "Adriano Souza");
  await repo.upsertClienteByTelefone("5514991000004", "Aline Costa");
  await repo.upsertClienteByTelefone("5514991000005", "Alana Aranha");
  await repo.upsertClienteByTelefone("5514991000006", "Nathalia Lima");
  await repo.upsertClienteByTelefone("5514991000007", "Áurea Mendes");
  await repo.upsertClienteByTelefone("5514991636241", "Camila Prefixo");

  const buscar = async (q: string) => {
    const res = await handleApiRequest(
      new Request(`https://espaco-romero.pages.dev/api/admin/clientes?busca=${encodeURIComponent(q)}`, {
        headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
      }),
      { env, repo, nowMs: () => FIXED_NOW_MS }
    );
    assertEquals(res.status, 200);
    const json = await res.json();
    return (json.clientes as Array<{ nome: string }>).map((c) => c.nome);
  };

  // ADR -> Adriana, Adrielly, Adriano, e só eles
  assertEquals(await buscar("ADR"), ["Adriana Bezerra", "Adriano Souza", "Adrielly Silva"]);

  // ALI -> Aline, e NÃO mostra Nathalia
  const aliRes = await buscar("ALI");
  assertEquals(aliRes, ["Aline Costa"]);
  assert(!aliRes.includes("Nathalia Lima"), "ALI não pode mostrar Nathalia");

  // AL -> Alana e Aline (ambos começam com AL)
  assertEquals(await buscar("AL"), ["Alana Aranha", "Aline Costa"]);

  // Ignora acento e maiúscula/minúscula: "aur" encontra "Áurea Mendes"
  assertEquals(await buscar("aur"), ["Áurea Mendes"]);

  // Busca por telefone pelos dígitos, ignorando formatação
  assertEquals(await buscar("(14) 99163-6241"), ["Camila Prefixo"]);
  assertEquals(await buscar("991636241"), ["Camila Prefixo"]);

  // Verifica presença dos dropdowns suspensos e campos de duração em admin.html / admin.js
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));
  assert(
    adminHtml.includes('id="clientes-busca-dropdown"') &&
      adminHtml.includes('id="ag-cliente-dropdown"') &&
      adminHtml.includes('id="ag-duracao-horas"') &&
      adminHtml.includes('id="ag-duracao-minutos"') &&
      adminHtml.includes("Duração deste atendimento"),
    "HTML deve ter lista suspensa de clientes e campo 'Duração deste atendimento'"
  );
  assert(adminJs.includes("renderClientAutocompleteDropdown"));
});

Deno.test("42. Financeiro: seletor Dia/Semana/Mês/Ano, seção 'Por serviço' clicável e lista sem repetir nome da cliente ou serviço", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  // Simula os 6 atendimentos concluídos e pagos do exemplo real:
  // Blindagem 3x (R$ 270,00), Alongamento 1x (R$ 170,00), Esmaltação em gel 1x (R$ 70,00), Manicure mão 1x (R$ 35,00)
  const atendimentos = [
    { nome: "Karina labriola", tel: "5514981229555", srv: 3, valor: 9000, hora: "08:00", fim: "09:30", forma: "Pix" },
    { nome: "Kathellen maia", tel: "5514981220002", srv: 3, valor: 9000, hora: "09:30", fim: "11:00", forma: "Pix" },
    { nome: "Bete riso", tel: "5514981220003", srv: 3, valor: 9000, hora: "11:00", fim: "12:30", forma: "Cartão de débito" },
    { nome: "Cintia priscila", tel: "5514981220004", srv: 1, valor: 17000, hora: "13:00", fim: "15:30", forma: "Pix" },
    { nome: "Érica Rodrigues", tel: "5514981220005", srv: 5, valor: 7000, hora: "15:30", fim: "17:00", forma: "Pix" },
    { nome: "Ana Julia neves", tel: "5514981220006", srv: 7, valor: 3500, hora: "17:00", fim: "18:30", forma: "Pix" },
  ];

  for (const item of atendimentos) {
    const ag = await repo.createAgendamento({
      cliente_nome: item.nome,
      cliente_telefone: item.tel,
      servico_id: item.srv,
      inicio: saoPauloLocalToIso("2026-12-11", item.hora),
      fim: saoPauloLocalToIso("2026-12-11", item.fim),
      status: "confirmado",
      origem: "site",
    });
    const pagRes = await handleApiRequest(
      new Request(`https://espaco-romero.pages.dev/api/admin/agendamentos/${ag.id}/pagamento`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Password": env.ADMIN_PASSWORD!,
        },
        body: JSON.stringify({
          forma_pagamento: item.forma,
          valor_pago_centavos: item.valor,
        }),
      }),
      { env, repo, nowMs: () => FIXED_NOW_MS }
    );
    assertEquals(pagRes.status, 200);
  }

  const finRes = await handleApiRequest(
    new Request("https://espaco-romero.pages.dev/api/admin/financeiro?data_inicio=2026-12-01&data_fim=2026-12-31", {
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
    }),
    { env, repo, nowMs: () => FIXED_NOW_MS }
  );
  assertEquals(finRes.status, 200);
  const finData = await finRes.json();

  assertEquals(finData.total_receitas_centavos, 54500);
  assertEquals(finData.por_servico.length, 4);
  assertEquals(finData.por_servico[0].servico_nome, "Blindagem nas unhas naturais");
  assertEquals(finData.por_servico[0].quantidade, 3);
  assertEquals(finData.por_servico[0].valor_total_formatado, "R$ 270,00");
  assertEquals(finData.por_servico[1].servico_nome, "Alongamento");
  assertEquals(finData.por_servico[1].quantidade, 1);
  assertEquals(finData.por_servico[1].valor_total_formatado, "R$ 170,00");
  assertEquals(finData.por_servico[2].servico_nome, "Esmaltação em gel nas unhas naturais");
  assertEquals(finData.por_servico[2].quantidade, 1);
  assertEquals(finData.por_servico[2].valor_total_formatado, "R$ 70,00");
  assertEquals(finData.por_servico[3].servico_nome, "Manicure mão simples");
  assertEquals(finData.por_servico[3].quantidade, 1);
  assertEquals(finData.por_servico[3].valor_total_formatado, "R$ 35,00");

  // Verifica formatação limpa do título e da linha 2 no admin.js (sem repetir nome da cliente nem do serviço)
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));

  assert(
    adminHtml.includes('id="fin-periodo-presets"') &&
      adminHtml.includes('data-fin-modo="dia"') &&
      adminHtml.includes('data-fin-modo="semana"') &&
      adminHtml.includes('data-fin-modo="mes"') &&
      adminHtml.includes('data-fin-modo="ano"') &&
      adminHtml.includes('id="fin-por-servico-section"') &&
      adminHtml.includes('id="btn-fin-ver-servico"') &&
      adminHtml.includes("Ver por serviço") &&
      adminHtml.includes('id="fin-por-servico-list" class="fin-por-servico-list hidden"'),
    "Financeiro deve conter seletor Dia/Semana/Mês/Ano e 'Ver por serviço' fechado por padrão"
  );

  const fnTituloMatch = adminJs.match(/function getLancamentoTituloLimpo\(l\) \{[\s\S]*?\n\}/);
  assert(fnTituloMatch, "Função getLancamentoTituloLimpo deve existir em admin.js");
  const getLancamentoTituloLimpo = new Function(
    `${fnTituloMatch[0]}; return getLancamentoTituloLimpo;`
  )() as (l: Record<string, unknown>) => string;

  // Mesmo num registro legado salvo como "Blindagem nas unhas naturais — Karina labriola", o título é só o nome do serviço
  assertEquals(
    getLancamentoTituloLimpo({
      descricao: "Blindagem nas unhas naturais — Karina labriola",
      servico_nome: "Blindagem nas unhas naturais",
      cliente_nome: "Karina labriola",
    }),
    "Blindagem nas unhas naturais"
  );
  assert(
    !adminJs.includes("`${l.cliente_nome} (${l.servico_nome})`"),
    "Linha 2 do lançamento não pode repetir o nome do serviço entre parênteses junto ao cliente"
  );
});

Deno.test("43. Todos os agendamentos: busca ao digitar por prefixo/telefone, pop-up 'Busca avançada' e selos removíveis", async () => {
  const repo = new InMemoryRepository();
  const env = createTestEnv();

  await repo.createAgendamento({
    cliente_nome: "Adriana Bezerra",
    cliente_telefone: "5514991636241",
    servico_id: 3, // Blindagem
    inicio: saoPauloLocalToIso("2026-12-15", "09:00"),
    fim: saoPauloLocalToIso("2026-12-15", "10:30"),
    origem: "site",
  });
  await repo.createAgendamento({
    cliente_nome: "Áurea Mendes",
    cliente_telefone: "5514991000002",
    servico_id: 1, // Alongamento
    inicio: saoPauloLocalToIso("2026-12-15", "11:00"),
    fim: saoPauloLocalToIso("2026-12-15", "13:30"),
    origem: "site",
  });
  await repo.createAgendamento({
    cliente_nome: "Nathalia Lima",
    cliente_telefone: "5514991000003",
    servico_id: 7, // Manicure mão simples
    inicio: saoPauloLocalToIso("2026-12-15", "14:00"),
    fim: saoPauloLocalToIso("2026-12-15", "15:30"),
    origem: "whatsapp",
  });

  const buscarTodos = async (cliente: string) => {
    const res = await handleApiRequest(
      new Request(
        `https://espaco-romero.pages.dev/api/admin/agendamentos?cliente=${encodeURIComponent(cliente)}`,
        { headers: { "X-Admin-Password": env.ADMIN_PASSWORD! } }
      ),
      { env, repo, nowMs: () => FIXED_NOW_MS }
    );
    assertEquals(res.status, 200);
    const data = await res.json();
    return (data.agendamentos as Array<{ cliente_nome: string }>).map((a) => a.cliente_nome);
  };

  // Prefixo ignorando maiúscula/minúscula e acento (não busca no meio do nome)
  assertEquals(await buscarTodos("ADR"), ["Adriana Bezerra"]);
  assertEquals(await buscarTodos("aur"), ["Áurea Mendes"]);
  assertEquals(await buscarTodos("ALI"), [], "'ALI' não pode retornar Nathalia Lima");

  // Dígitos do telefone ignorando formatação
  assertEquals(await buscarTodos("(14) 99163-6241"), ["Adriana Bezerra"]);
  assertEquals(await buscarTodos("991636241"), ["Adriana Bezerra"]);

  // Verifica HTML e JS da aba Todos os agendamentos e modal Busca avançada
  const readFileBytes = (Deno as unknown as { readFile(path: string): Promise<Uint8Array> }).readFile;
  const adminHtml = new TextDecoder().decode(await readFileBytes("./public/admin.html"));
  const adminJs = new TextDecoder().decode(await readFileBytes("./public/admin.js"));

  const tabTodosStart = adminHtml.indexOf('id="tab-todos"');
  const tabClientesStart = adminHtml.indexOf('id="tab-clientes"');
  assert(tabTodosStart > 0 && tabClientesStart > tabTodosStart);
  const tabTodosHtml = adminHtml.slice(tabTodosStart, tabClientesStart);

  assert(
    tabTodosHtml.includes('id="todos-cliente"') &&
      tabTodosHtml.includes('id="btn-todos-busca-avancada"') &&
      tabTodosHtml.includes("Busca avançada") &&
      tabTodosHtml.includes('id="todos-active-filters"') &&
      tabTodosHtml.includes('id="btn-todos-new-ag"') &&
      tabTodosHtml.includes('id="todos-count"'),
    "Topo de Todos os agendamentos deve ter busca, botão Busca avançada, selos ativos, + Novo agendamento e contagem"
  );
  assert(
    !tabTodosHtml.includes('id="todos-data-inicio"') &&
      !tabTodosHtml.includes('id="todos-data-fim"') &&
      !tabTodosHtml.includes('id="todos-servico"') &&
      !tabTodosHtml.includes('id="todos-status"') &&
      !tabTodosHtml.includes(">Filtrar<"),
    "Filtros avançados e botão Filtrar não devem ficar expostos na tela de Todos os agendamentos"
  );

  const modalFiltrosStart = adminHtml.indexOf('id="modal-todos-filtros"');
  const modalSrvStart = adminHtml.indexOf('id="modal-servico"');
  assert(modalFiltrosStart > 0 && modalSrvStart > modalFiltrosStart);
  const modalFiltrosHtml = adminHtml.slice(modalFiltrosStart, modalSrvStart);

  assert(
    modalFiltrosHtml.includes('id="todos-data-inicio"') &&
      modalFiltrosHtml.includes('id="todos-data-fim"') &&
      modalFiltrosHtml.includes('id="todos-servico"') &&
      modalFiltrosHtml.includes('id="todos-status"') &&
      modalFiltrosHtml.includes('id="btn-todos-aplicar"') &&
      modalFiltrosHtml.includes(">Aplicar<") &&
      modalFiltrosHtml.includes('id="btn-todos-limpar"') &&
      modalFiltrosHtml.includes(">Limpar<"),
    "Pop-up Busca avançada deve conter De, Até, Serviço, Status, Aplicar e Limpar"
  );

  assert(
    adminJs.includes('document.getElementById("todos-cliente").addEventListener("input"') &&
      adminJs.includes("renderTodosActiveFilterChips") &&
      adminJs.includes("`Serviço: ${srv ? srv.nome : f.servicoId}`") &&
      adminJs.includes("`Status: ${TODOS_STATUS_LABELS[f.status] || f.status}`") &&
      adminJs.includes("filter-chip-remove"),
    "admin.js deve filtrar ao digitar em #todos-cliente e renderizar selos removíveis com ×"
  );
});
