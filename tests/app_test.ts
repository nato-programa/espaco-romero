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
        "X-Admin-Password": env.ADMIN_PASSWORD!,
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
          "X-Admin-Password": env.ADMIN_PASSWORD!,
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
          "X-Admin-Password": env.ADMIN_PASSWORD!,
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
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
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
      headers: { "X-Admin-Password": env.ADMIN_PASSWORD! },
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
        "X-Admin-Password": env.ADMIN_PASSWORD!,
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


