import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { matchesClientPrefixSearch, normalizePhone, phoneMatchVariants } from "./scheduling.ts";
import {
  Agendamento,
  AtualizarAgendamentoInput,
  AtualizarClienteInput,
  AtualizarLancamentoInput,
  Bloqueio,
  Cliente,
  ClienteResumo,
  Configuracoes,
  ConversaWhatsapp,
  FiltroAgendamentos,
  LancamentoFinanceiro,
  MensagemHistorico,
  NovoAgendamentoInput,
  NovoLancamentoInput,
  Repository,
  Servico,
  SlotConflictError,
  TipoLancamento,
} from "./types.ts";

function toIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  const parsed = Date.parse(String(val));
  return Number.isNaN(parsed) ? String(val) : new Date(parsed).toISOString();
}

function toIsoNullable(val: unknown): string | null {
  if (val === null || val === undefined || val === "") return null;
  return toIso(val);
}

function parseIntArray(val: unknown): number[] {
  if (Array.isArray(val)) {
    return val.map((n) => Number(n)).filter((n) => !Number.isNaN(n));
  }
  if (typeof val === "string") {
    const cleaned = val.replace(/^\{|\}$/g, "").trim();
    if (!cleaned) return [];
    return cleaned
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => !Number.isNaN(n));
  }
  return [2, 3, 4, 5, 6];
}

function parseHistorico(val: unknown): MensagemHistorico[] {
  if (Array.isArray(val)) return val as MensagemHistorico[];
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapServico(row: Record<string, unknown>): Servico {
  return {
    id: Number(row.id),
    nome: String(row.nome),
    preco_centavos: Number(row.preco_centavos),
    duracao_minutos: Number(row.duracao_minutos),
    ativo: Boolean(row.ativo),
    confirmar_duracao: Boolean(row.confirmar_duracao ?? false),
  };
}

function mapAgendamento(row: Record<string, unknown>): Agendamento {
  return {
    id: Number(row.id),
    cliente_nome: String(row.cliente_nome),
    cliente_telefone: String(row.cliente_telefone),
    servico_id: Number(row.servico_id),
    servico_nome: row.servico_nome ? String(row.servico_nome) : undefined,
    preco_centavos: row.preco_centavos !== undefined && row.preco_centavos !== null
      ? Number(row.preco_centavos)
      : undefined,
    duracao_minutos: row.duracao_minutos !== undefined && row.duracao_minutos !== null
      ? Number(row.duracao_minutos)
      : undefined,
    inicio: toIso(row.inicio),
    fim: toIso(row.fim),
    status: String(row.status) as Agendamento["status"],
    origem: String(row.origem) as Agendamento["origem"],
    ia_ativa: Boolean(row.ia_ativa),
    lembrete_enviado_em: toIsoNullable(row.lembrete_enviado_em),
    criado_em: toIso(row.criado_em),
    sessao_id: row.sessao_id ? String(row.sessao_id) : null,
    serie_id: row.serie_id ? String(row.serie_id) : null,
    override_bloqueio: Boolean(row.override_bloqueio ?? false),
    forma_pagamento: row.forma_pagamento ? String(row.forma_pagamento) : null,
    valor_pago_centavos:
      row.valor_pago_centavos !== undefined && row.valor_pago_centavos !== null
        ? Number(row.valor_pago_centavos)
        : null,
    pago_em: toIsoNullable(row.pago_em),
    pagamento_observacao: String(row.pagamento_observacao ?? ""),
  };
}

function mapLancamento(row: Record<string, unknown>): LancamentoFinanceiro {
  return {
    id: Number(row.id),
    tipo: String(row.tipo) as TipoLancamento,
    descricao: String(row.descricao),
    valor_centavos: Number(row.valor_centavos),
    data: toDateYMDNullable(row.data) ?? "",
    pago: Boolean(row.pago),
    forma_pagamento: row.forma_pagamento ? String(row.forma_pagamento) : null,
    observacao: String(row.observacao ?? ""),
    agendamento_id:
      row.agendamento_id !== undefined && row.agendamento_id !== null
        ? Number(row.agendamento_id)
        : null,
    criado_em: toIso(row.criado_em),
    cliente_nome: row.cliente_nome ? String(row.cliente_nome) : undefined,
    servico_id:
      row.servico_id !== undefined && row.servico_id !== null
        ? Number(row.servico_id)
        : undefined,
    servico_nome: row.servico_nome ? String(row.servico_nome) : undefined,
  };
}

function toDateYMDNullable(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  const s = String(val).trim();
  if (!s) return null;
  return s.slice(0, 10);
}

function mapCliente(row: Record<string, unknown>): Cliente {
  return {
    id: Number(row.id),
    nome: String(row.nome),
    telefone: String(row.telefone),
    data_nascimento: toDateYMDNullable(row.data_nascimento),
    anotacoes: String(row.anotacoes ?? ""),
    bloqueado: Boolean(row.bloqueado ?? false),
    criado_em: toIso(row.criado_em),
    atualizado_em: toIso(row.atualizado_em),
  };
}

function computeClienteResumos(
  clientes: Cliente[],
  agendamentos: Agendamento[],
  nowIso: string,
  busca?: string
): ClienteResumo[] {
  const nowMs = Date.parse(nowIso);
  const termo = (busca ?? "").trim();

  const resumos: ClienteResumo[] = [];

  for (const c of clientes) {
    if (termo && !matchesClientPrefixSearch(c.nome, c.telefone, termo)) {
      continue;
    }

    const variants = new Set(phoneMatchVariants(c.telefone));
    variants.add(c.telefone);

    let ultimoAtendimento: string | null = null;
    let proximoAgendamento: string | null = null;
    let totalAtendimentos = 0;
    let totalRealizados = 0;
    let totalGastoCentavos = 0;

    for (const a of agendamentos) {
      if (!variants.has(normalizePhone(a.cliente_telefone)) && !variants.has(a.cliente_telefone)) {
        continue;
      }
      if (a.status === "cancelado") continue;

      totalAtendimentos++;
      // Total gasto soma todos os agendamentos confirmados + concluídos (exclui apenas cancelados)
      totalGastoCentavos += Number(a.preco_centavos ?? 0);
      const iniMs = Date.parse(a.inicio);
      const fimMs = Date.parse(a.fim);
      const realizado = a.status === "concluido" || (a.status === "confirmado" && fimMs <= nowMs);

      if (realizado) {
        totalRealizados++;
        if (!ultimoAtendimento || iniMs > Date.parse(ultimoAtendimento)) {
          ultimoAtendimento = a.inicio;
        }
      } else if (a.status === "confirmado" && iniMs > nowMs) {
        if (!proximoAgendamento || iniMs < Date.parse(proximoAgendamento)) {
          proximoAgendamento = a.inicio;
        }
      }
    }

    resumos.push({
      ...c,
      ultimo_atendimento: ultimoAtendimento,
      proximo_agendamento: proximoAgendamento,
      total_atendimentos: totalAtendimentos,
      total_realizados: totalRealizados,
      total_gasto_centavos: totalGastoCentavos,
    });
  }

  return resumos.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
}

function filterAgendamentosList(
  lista: Agendamento[],
  filtro?: FiltroAgendamentos
): Agendamento[] {
  if (!filtro) return lista;
  const nowMs = Date.parse(filtro.nowIso || new Date().toISOString());
  const startMs = filtro.dataInicioIso ? Date.parse(filtro.dataInicioIso) : null;
  const endMs = filtro.dataFimIso ? Date.parse(filtro.dataFimIso) : null;
  const clienteTermo = (filtro.cliente ?? "").trim().toLowerCase();
  const clienteDigits = clienteTermo.replace(/\D+/g, "");
  const clienteVariants =
    clienteDigits.length >= 8 ? new Set(phoneMatchVariants(clienteDigits)) : null;

  return lista.filter((a) => {
    const iniMs = Date.parse(a.inicio);
    const fimMs = Date.parse(a.fim);

    if (startMs !== null && fimMs <= startMs) return false;
    if (endMs !== null && iniMs >= endMs) return false;

    if (filtro.servicoId !== undefined && a.servico_id !== filtro.servicoId) {
      return false;
    }

    if (filtro.status && filtro.status !== "todos") {
      if (filtro.status === "realizado" || filtro.status === "concluido") {
        if (a.status !== "concluido") return false;
      } else if (filtro.status === "pendente") {
        if (a.status !== "confirmado" || iniMs < nowMs) return false;
      } else if (a.status !== filtro.status) {
        return false;
      }
    }

    if (clienteTermo) {
      const matchNome = a.cliente_nome.toLowerCase().includes(clienteTermo);
      const normTel = normalizePhone(a.cliente_telefone);
      const matchTel =
        clienteDigits.length > 0 &&
        (a.cliente_telefone.includes(clienteDigits) ||
          normTel.includes(clienteDigits) ||
          Boolean(clienteVariants && clienteVariants.has(normTel)));
      if (!matchNome && !matchTel) return false;
    }

    return true;
  });
}

function mapBloqueio(row: Record<string, unknown>): Bloqueio {
  return {
    id: Number(row.id),
    inicio: toIso(row.inicio),
    fim: toIso(row.fim),
    motivo: String(row.motivo),
  };
}

function mapConfiguracoes(row: Record<string, unknown>): Configuracoes {
  return {
    horario_inicio: String(row.horario_inicio ?? "09:00"),
    horario_fim: String(row.horario_fim ?? "19:00"),
    dias_funcionamento: parseIntArray(row.dias_funcionamento),
    almoco_ativo: Boolean(row.almoco_ativo ?? true),
    almoco_inicio: String(row.almoco_inicio ?? "12:00"),
    almoco_fim: String(row.almoco_fim ?? "13:00"),
    saudacao: String(
      row.saudacao ??
        "Oi, tudo bem? Aqui é a assistente do Espaço Romero 💅 Como posso te ajudar hoje?"
    ),
    usar_emoji: String(row.usar_emoji) === "nao" ? "nao" : "sim",
    nome_assistente: String(row.nome_assistente ?? "Assistente do Espaço Romero"),
    tom_assistente: String(row.tom_assistente ?? "Simpático, acolhedor e objetivo"),
    ia_ativa_global: Boolean(row.ia_ativa_global ?? true),
  };
}

function mapConversa(row: Record<string, unknown>): ConversaWhatsapp {
  return {
    telefone: String(row.telefone),
    cliente_nome: String(row.cliente_nome ?? ""),
    ia_ativa: Boolean(row.ia_ativa),
    motivo_pausa: row.motivo_pausa ? String(row.motivo_pausa) : null,
    historico: parseHistorico(row.historico),
    atualizado_em: toIso(row.atualizado_em),
  };
}

function isOverlapDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code;
  return code === "23P01" || msg.includes("agendamentos_sem_sobreposicao");
}

export class NeonRepository implements Repository {
  private sql: NeonQueryFunction<false, false>;

  constructor(databaseUrl: string) {
    if (!databaseUrl) {
      throw new Error("DATABASE_URL não configurada nas variáveis de ambiente.");
    }
    this.sql = neon(databaseUrl);
  }

  async listServicos(onlyActive = false): Promise<Servico[]> {
    const rows = onlyActive
      ? await this.sql`
          SELECT id, nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao
          FROM catalogo_servicos
          WHERE ativo = TRUE
          ORDER BY preco_centavos DESC, id ASC
        `
      : await this.sql`
          SELECT id, nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao
          FROM catalogo_servicos
          ORDER BY preco_centavos DESC, id ASC
        `;
    return (rows as Record<string, unknown>[]).map(mapServico);
  }

  async getServicoById(id: number): Promise<Servico | null> {
    const rows = await this.sql`
      SELECT id, nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao
      FROM catalogo_servicos
      WHERE id = ${id}
      LIMIT 1
    `;
    const list = rows as Record<string, unknown>[];
    return list.length > 0 ? mapServico(list[0]) : null;
  }

  async createServico(input: Omit<Servico, "id">): Promise<Servico> {
    const rows = await this.sql`
      INSERT INTO catalogo_servicos (nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao)
      VALUES (${input.nome}, ${input.preco_centavos}, ${input.duracao_minutos}, ${input.ativo}, ${input.confirmar_duracao})
      RETURNING id, nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao
    `;
    return mapServico((rows as Record<string, unknown>[])[0]);
  }

  async updateServico(id: number, patch: Partial<Omit<Servico, "id">>): Promise<Servico | null> {
    const current = await this.getServicoById(id);
    if (!current) return null;

    const nome = patch.nome ?? current.nome;
    const preco = patch.preco_centavos ?? current.preco_centavos;
    const duracao = patch.duracao_minutos ?? current.duracao_minutos;
    const ativo = patch.ativo ?? current.ativo;
    const confirmarDuracao =
      patch.confirmar_duracao !== undefined
        ? patch.confirmar_duracao
        : patch.duracao_minutos !== undefined
        ? false
        : current.confirmar_duracao;

    const rows = await this.sql`
      UPDATE catalogo_servicos
      SET nome = ${nome},
          preco_centavos = ${preco},
          duracao_minutos = ${duracao},
          ativo = ${ativo},
          confirmar_duracao = ${confirmarDuracao}
      WHERE id = ${id}
      RETURNING id, nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao
    `;
    const list = rows as Record<string, unknown>[];
    return list.length > 0 ? mapServico(list[0]) : null;
  }

  async getConfiguracoes(): Promise<Configuracoes> {
    const rows = await this.sql`
      SELECT * FROM configuracoes WHERE id = 1 LIMIT 1
    `;
    const list = rows as Record<string, unknown>[];
    if (list.length > 0) return mapConfiguracoes(list[0]);

    const inserted = await this.sql`
      INSERT INTO configuracoes (id) VALUES (1)
      ON CONFLICT (id) DO UPDATE SET id = 1
      RETURNING *
    `;
    return mapConfiguracoes((inserted as Record<string, unknown>[])[0]);
  }

  async updateConfiguracoes(patch: Partial<Configuracoes>): Promise<Configuracoes> {
    const current = await this.getConfiguracoes();
    const next: Configuracoes = {
      horario_inicio: patch.horario_inicio ?? current.horario_inicio,
      horario_fim: patch.horario_fim ?? current.horario_fim,
      dias_funcionamento: patch.dias_funcionamento ?? current.dias_funcionamento,
      almoco_ativo: patch.almoco_ativo ?? current.almoco_ativo,
      almoco_inicio: patch.almoco_inicio ?? current.almoco_inicio,
      almoco_fim: patch.almoco_fim ?? current.almoco_fim,
      saudacao: patch.saudacao ?? current.saudacao,
      usar_emoji: patch.usar_emoji ?? current.usar_emoji,
      nome_assistente: patch.nome_assistente ?? current.nome_assistente,
      tom_assistente: patch.tom_assistente ?? current.tom_assistente,
      ia_ativa_global: patch.ia_ativa_global ?? current.ia_ativa_global,
    };

    const rows = await this.sql`
      UPDATE configuracoes
      SET horario_inicio = ${next.horario_inicio},
          horario_fim = ${next.horario_fim},
          dias_funcionamento = ${next.dias_funcionamento},
          almoco_ativo = ${next.almoco_ativo},
          almoco_inicio = ${next.almoco_inicio},
          almoco_fim = ${next.almoco_fim},
          saudacao = ${next.saudacao},
          usar_emoji = ${next.usar_emoji},
          nome_assistente = ${next.nome_assistente},
          tom_assistente = ${next.tom_assistente},
          ia_ativa_global = ${next.ia_ativa_global}
      WHERE id = 1
      RETURNING *
    `;
    return mapConfiguracoes((rows as Record<string, unknown>[])[0]);
  }

  async listAgendamentosRange(inicioIso: string, fimIso: string): Promise<Agendamento[]> {
    const rows = await this.sql`
      SELECT a.*,
             s.nome AS servico_nome,
             s.preco_centavos,
             s.duracao_minutos
      FROM agendamentos a
      JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE a.fim > ${inicioIso}::timestamptz
        AND a.inicio < ${fimIso}::timestamptz
      ORDER BY a.inicio ASC
    `;
    return (rows as Record<string, unknown>[]).map(mapAgendamento);
  }

  async listAllAgendamentos(filtro?: FiltroAgendamentos): Promise<Agendamento[]> {
    const rows = await this.sql`
      SELECT a.*,
             s.nome AS servico_nome,
             s.preco_centavos,
             s.duracao_minutos
      FROM agendamentos a
      JOIN catalogo_servicos s ON s.id = a.servico_id
      ORDER BY a.inicio ASC
    `;
    const mapped = (rows as Record<string, unknown>[]).map(mapAgendamento);
    return filterAgendamentosList(mapped, filtro);
  }

  async listAgendamentosPorTelefone(telefone: string): Promise<Agendamento[]> {
    const variants = phoneMatchVariants(telefone);
    if (variants.length === 0) return [];
    const rows = await this.sql`
      SELECT a.*,
             s.nome AS servico_nome,
             s.preco_centavos,
             s.duracao_minutos
      FROM agendamentos a
      JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE a.cliente_telefone = ANY(${variants})
      ORDER BY a.inicio DESC
    `;
    return (rows as Record<string, unknown>[]).map(mapAgendamento);
  }

  async listAgendamentosAtivosPorTelefone(
    telefone: string,
    aPartirDeIso: string
  ): Promise<Agendamento[]> {
    const variants = phoneMatchVariants(telefone);
    if (variants.length === 0) return [];

    const rows = await this.sql`
      SELECT a.*,
             s.nome AS servico_nome,
             s.preco_centavos,
             s.duracao_minutos
      FROM agendamentos a
      JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE a.cliente_telefone = ANY(${variants})
        AND a.status = 'confirmado'
        AND a.inicio >= ${aPartirDeIso}::timestamptz
      ORDER BY a.inicio ASC
    `;
    return (rows as Record<string, unknown>[]).map(mapAgendamento);
  }

  async getAgendamentoById(id: number): Promise<Agendamento | null> {
    const rows = await this.sql`
      SELECT a.*,
             s.nome AS servico_nome,
             s.preco_centavos,
             s.duracao_minutos
      FROM agendamentos a
      JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE a.id = ${id}
      LIMIT 1
    `;
    const list = rows as Record<string, unknown>[];
    return list.length > 0 ? mapAgendamento(list[0]) : null;
  }

  async createAgendamento(input: NovoAgendamentoInput): Promise<Agendamento> {
    const tel = normalizePhone(input.cliente_telefone);
    const status = input.status ?? "confirmado";
    const iaAtiva = input.ia_ativa ?? true;
    const sessaoId = input.sessao_id ?? null;
    const serieId = input.serie_id ?? null;
    const overrideBloqueio = Boolean(input.override_bloqueio ?? false);

    if (status === "confirmado") {
      const conflicts = await this.sql`
        SELECT id FROM agendamentos
        WHERE status = 'confirmado'
          AND inicio < ${input.fim}::timestamptz
          AND fim > ${input.inicio}::timestamptz
        LIMIT 1
      `;
      if ((conflicts as unknown[]).length > 0) {
        throw new SlotConflictError();
      }
    }

    try {
      const inserted = await this.sql`
        INSERT INTO agendamentos (
          cliente_nome, cliente_telefone, servico_id,
          inicio, fim, status, origem, ia_ativa,
          sessao_id, serie_id, override_bloqueio
        )
        VALUES (
          ${input.cliente_nome.trim()}, ${tel}, ${input.servico_id},
          ${input.inicio}::timestamptz, ${input.fim}::timestamptz,
          ${status}, ${input.origem}, ${iaAtiva},
          ${sessaoId}::uuid, ${serieId}::uuid, ${overrideBloqueio}
        )
        RETURNING id
      `;
      const newId = Number((inserted as Record<string, unknown>[])[0].id);

      if (tel && tel !== "00000000000" && input.cliente_nome.trim()) {
        await this.upsertClienteByTelefone(tel, input.cliente_nome.trim());
      }

      const created = await this.getAgendamentoById(newId);
      if (!created) throw new Error("Falha ao carregar agendamento criado.");
      return created;
    } catch (err) {
      if (isOverlapDbError(err)) {
        throw new SlotConflictError();
      }
      throw err;
    }
  }

  async updateAgendamento(
    id: number,
    patch: AtualizarAgendamentoInput
  ): Promise<Agendamento | null> {
    const current = await this.getAgendamentoById(id);
    if (!current) return null;

    const clienteNome = patch.cliente_nome !== undefined
      ? patch.cliente_nome.trim()
      : current.cliente_nome;
    const clienteTelefone = patch.cliente_telefone !== undefined
      ? normalizePhone(patch.cliente_telefone)
      : current.cliente_telefone;
    const servicoId = patch.servico_id ?? current.servico_id;
    const inicio = patch.inicio ?? current.inicio;
    const fim = patch.fim ?? current.fim;
    const status = patch.status ?? current.status;
    const iaAtiva = patch.ia_ativa ?? current.ia_ativa;
    const lembreteEnviado =
      patch.lembrete_enviado_em !== undefined
        ? patch.lembrete_enviado_em
        : patch.inicio && patch.inicio !== current.inicio
        ? null
        : current.lembrete_enviado_em;
    const sessaoId = patch.sessao_id !== undefined ? patch.sessao_id : current.sessao_id;
    const serieId = patch.serie_id !== undefined ? patch.serie_id : current.serie_id;
    const overrideBloqueio =
      patch.override_bloqueio !== undefined
        ? patch.override_bloqueio
        : current.override_bloqueio;
    const formaPagamento =
      patch.forma_pagamento !== undefined
        ? patch.forma_pagamento
        : current.forma_pagamento;
    const valorPagoCentavos =
      patch.valor_pago_centavos !== undefined
        ? patch.valor_pago_centavos
        : current.valor_pago_centavos;
    const pagoEm =
      patch.pago_em !== undefined ? patch.pago_em : current.pago_em;
    const pagamentoObs =
      patch.pagamento_observacao !== undefined
        ? patch.pagamento_observacao
        : current.pagamento_observacao;

    if (status === "confirmado") {
      const conflicts = await this.sql`
        SELECT id FROM agendamentos
        WHERE status = 'confirmado'
          AND id <> ${id}
          AND inicio < ${fim}::timestamptz
          AND fim > ${inicio}::timestamptz
        LIMIT 1
      `;
      if ((conflicts as unknown[]).length > 0) {
        throw new SlotConflictError();
      }
    }

    try {
      await this.sql`
        UPDATE agendamentos
        SET cliente_nome = ${clienteNome},
            cliente_telefone = ${clienteTelefone},
            servico_id = ${servicoId},
            inicio = ${inicio}::timestamptz,
            fim = ${fim}::timestamptz,
            status = ${status},
            ia_ativa = ${iaAtiva},
            lembrete_enviado_em = ${lembreteEnviado},
            sessao_id = ${sessaoId}::uuid,
            serie_id = ${serieId}::uuid,
            override_bloqueio = ${overrideBloqueio},
            forma_pagamento = ${formaPagamento},
            valor_pago_centavos = ${valorPagoCentavos},
            pago_em = ${pagoEm}::timestamptz,
            pagamento_observacao = ${pagamentoObs}
        WHERE id = ${id}
      `;

      // Se a dona pausou/ativou a IA no agendamento, sincroniza com a conversa do WhatsApp desse telefone
      if (patch.ia_ativa !== undefined && clienteTelefone) {
        await this.setIaAtivaTelefone(
          clienteTelefone,
          patch.ia_ativa,
          patch.ia_ativa ? null : "Pausado pela administradora"
        );
      }

      return await this.getAgendamentoById(id);
    } catch (err) {
      if (isOverlapDbError(err)) {
        throw new SlotConflictError();
      }
      throw err;
    }
  }

  async cancelarSerieFutura(serieId: string, aPartirDeIso: string): Promise<number> {
    const rows = await this.sql`
      UPDATE agendamentos
      SET status = 'cancelado'
      WHERE serie_id = ${serieId}::uuid
        AND status = 'confirmado'
        AND inicio > ${aPartirDeIso}::timestamptz
      RETURNING id
    `;
    return (rows as unknown[]).length;
  }

  async listClientesComResumo(nowIso: string, busca?: string): Promise<ClienteResumo[]> {
    const [clientesRows, agendamentos] = await Promise.all([
      this.sql`SELECT id, nome, telefone, data_nascimento, anotacoes, bloqueado, criado_em, atualizado_em FROM clientes ORDER BY LOWER(nome) ASC`,
      this.listAllAgendamentos(),
    ]);
    const clientes = (clientesRows as Record<string, unknown>[]).map(mapCliente);
    return computeClienteResumos(clientes, agendamentos, nowIso, busca);
  }

  async getClienteById(id: number): Promise<Cliente | null> {
    const rows = await this.sql`
      SELECT id, nome, telefone, data_nascimento, anotacoes, bloqueado, criado_em, atualizado_em
      FROM clientes
      WHERE id = ${id}
      LIMIT 1
    `;
    const list = rows as Record<string, unknown>[];
    return list.length > 0 ? mapCliente(list[0]) : null;
  }

  async getClienteByTelefone(telefone: string): Promise<Cliente | null> {
    const variants = phoneMatchVariants(telefone);
    if (variants.length === 0) return null;
    const rows = await this.sql`
      SELECT id, nome, telefone, data_nascimento, anotacoes, bloqueado, criado_em, atualizado_em
      FROM clientes
      WHERE telefone = ANY(${variants})
      ORDER BY id ASC
      LIMIT 1
    `;
    const list = rows as Record<string, unknown>[];
    return list.length > 0 ? mapCliente(list[0]) : null;
  }

  async upsertClienteByTelefone(telefone: string, nome: string): Promise<Cliente> {
    const norm = normalizePhone(telefone);
    const nomeLimpo = nome.trim();
    const existente = await this.getClienteByTelefone(norm);
    if (existente) {
      if (nomeLimpo && (!existente.nome || existente.nome.length < 2)) {
        const updated = await this.sql`
          UPDATE clientes
          SET nome = ${nomeLimpo}, atualizado_em = NOW()
          WHERE id = ${existente.id}
          RETURNING id, nome, telefone, data_nascimento, anotacoes, bloqueado, criado_em, atualizado_em
        `;
        return mapCliente((updated as Record<string, unknown>[])[0]);
      }
      return existente;
    }

    const rows = await this.sql`
      INSERT INTO clientes (nome, telefone)
      VALUES (${nomeLimpo || "Cliente"}, ${norm})
      ON CONFLICT (telefone) DO UPDATE SET atualizado_em = NOW()
      RETURNING id, nome, telefone, data_nascimento, anotacoes, bloqueado, criado_em, atualizado_em
    `;
    return mapCliente((rows as Record<string, unknown>[])[0]);
  }

  async updateCliente(
    id: number,
    patch: AtualizarClienteInput,
    nowIso: string
  ): Promise<Cliente | null> {
    const atual = await this.getClienteById(id);
    if (!atual) return null;

    const novoNome = patch.nome !== undefined ? patch.nome.trim() : atual.nome;
    const novoTel =
      patch.telefone !== undefined
        ? normalizePhone(patch.telefone)
        : atual.telefone;
    const novaDataNasc =
      patch.data_nascimento !== undefined
        ? patch.data_nascimento && patch.data_nascimento.trim()
          ? patch.data_nascimento.trim()
          : null
        : atual.data_nascimento;
    const novasAnotacoes =
      patch.anotacoes !== undefined ? patch.anotacoes.trim() : atual.anotacoes;
    const novoBloqueado =
      patch.bloqueado !== undefined ? Boolean(patch.bloqueado) : atual.bloqueado;

    if (!novoNome || !novoTel) {
      throw new Error("Nome e telefone são obrigatórios.");
    }

    // Impede duplicar telefone já pertencente a outro cliente
    if (novoTel !== atual.telefone) {
      const outro = await this.getClienteByTelefone(novoTel);
      if (outro && outro.id !== id) {
        throw new Error("Já existe outro cliente cadastrado com esse telefone.");
      }
    }

    const updatedRows = await this.sql`
      UPDATE clientes
      SET nome = ${novoNome},
          telefone = ${novoTel},
          data_nascimento = ${novaDataNasc}::date,
          anotacoes = ${novasAnotacoes},
          bloqueado = ${novoBloqueado},
          atualizado_em = NOW()
      WHERE id = ${id}
      RETURNING id, nome, telefone, data_nascimento, anotacoes, bloqueado, criado_em, atualizado_em
    `;

    // Atualiza APENAS os agendamentos futuros do telefone antigo se nome ou telefone mudou
    if (novoNome !== atual.nome || novoTel !== atual.telefone) {
      const oldVariants = phoneMatchVariants(atual.telefone);
      if (oldVariants.length > 0) {
        await this.sql`
          UPDATE agendamentos
          SET cliente_nome = ${novoNome},
              cliente_telefone = ${novoTel}
          WHERE cliente_telefone = ANY(${oldVariants})
            AND status = 'confirmado'
            AND inicio >= ${nowIso}::timestamptz
        `;
      }
    }

    return mapCliente((updatedRows as Record<string, unknown>[])[0]);
  }

  async listAgendamentosParaLembrete(
    inicioIso: string,
    fimIso: string
  ): Promise<Agendamento[]> {
    const rows = await this.sql`
      SELECT a.*,
             s.nome AS servico_nome,
             s.preco_centavos,
             s.duracao_minutos
      FROM agendamentos a
      JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE a.status = 'confirmado'
        AND a.lembrete_enviado_em IS NULL
        AND a.inicio >= ${inicioIso}::timestamptz
        AND a.inicio < ${fimIso}::timestamptz
      ORDER BY a.inicio ASC
    `;
    return (rows as Record<string, unknown>[]).map(mapAgendamento);
  }

  async marcarLembreteEnviado(id: number, enviadoEmIso: string): Promise<void> {
    await this.sql`
      UPDATE agendamentos
      SET lembrete_enviado_em = ${enviadoEmIso}::timestamptz
      WHERE id = ${id}
    `;
  }

  async listBloqueiosRange(inicioIso: string, fimIso: string): Promise<Bloqueio[]> {
    const rows = await this.sql`
      SELECT id, inicio, fim, motivo
      FROM bloqueios
      WHERE fim > ${inicioIso}::timestamptz
        AND inicio < ${fimIso}::timestamptz
      ORDER BY inicio ASC
    `;
    return (rows as Record<string, unknown>[]).map(mapBloqueio);
  }

  async createBloqueio(input: Omit<Bloqueio, "id">): Promise<Bloqueio> {
    const rows = await this.sql`
      INSERT INTO bloqueios (inicio, fim, motivo)
      VALUES (${input.inicio}::timestamptz, ${input.fim}::timestamptz, ${input.motivo.trim()})
      RETURNING id, inicio, fim, motivo
    `;
    return mapBloqueio((rows as Record<string, unknown>[])[0]);
  }

  async deleteBloqueio(id: number): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM bloqueios WHERE id = ${id} RETURNING id
    `;
    return (rows as unknown[]).length > 0;
  }

  async getOrCreateConversa(
    telefone: string,
    clienteNome = ""
  ): Promise<ConversaWhatsapp> {
    const norm = normalizePhone(telefone);
    const variants = phoneMatchVariants(norm);

    const existing = await this.sql`
      SELECT * FROM conversas_whatsapp
      WHERE telefone = ANY(${variants})
      ORDER BY atualizado_em DESC
      LIMIT 1
    `;
    const list = existing as Record<string, unknown>[];
    if (list.length > 0) {
      const conv = mapConversa(list[0]);
      if (clienteNome && !conv.cliente_nome) {
        const updated = await this.sql`
          UPDATE conversas_whatsapp
          SET cliente_nome = ${clienteNome}, atualizado_em = NOW()
          WHERE telefone = ${conv.telefone}
          RETURNING *
        `;
        return mapConversa((updated as Record<string, unknown>[])[0]);
      }
      return conv;
    }

    const inserted = await this.sql`
      INSERT INTO conversas_whatsapp (telefone, cliente_nome, ia_ativa, historico)
      VALUES (${norm}, ${clienteNome}, TRUE, '[]'::jsonb)
      ON CONFLICT (telefone) DO UPDATE SET atualizado_em = NOW()
      RETURNING *
    `;
    return mapConversa((inserted as Record<string, unknown>[])[0]);
  }

  async listConversasRecentes(limit = 30): Promise<ConversaWhatsapp[]> {
    const rows = await this.sql`
      SELECT * FROM conversas_whatsapp
      ORDER BY ia_ativa ASC, atualizado_em DESC
      LIMIT ${limit}
    `;
    return (rows as Record<string, unknown>[]).map(mapConversa);
  }

  async appendMensagemConversa(
    telefone: string,
    msg: MensagemHistorico,
    clienteNome = ""
  ): Promise<ConversaWhatsapp> {
    const conv = await this.getOrCreateConversa(telefone, clienteNome);
    const novoHistorico = [...conv.historico, msg].slice(-14);
    const nomeFinal = clienteNome || conv.cliente_nome;

    const rows = await this.sql`
      UPDATE conversas_whatsapp
      SET historico = ${JSON.stringify(novoHistorico)}::jsonb,
          cliente_nome = ${nomeFinal},
          atualizado_em = NOW()
      WHERE telefone = ${conv.telefone}
      RETURNING *
    `;
    return mapConversa((rows as Record<string, unknown>[])[0]);
  }

  async updateClienteNomeConversa(
    telefone: string,
    clienteNome: string
  ): Promise<void> {
    const norm = normalizePhone(telefone);
    const nomeLimpo = clienteNome.trim();
    if (!norm || !nomeLimpo) return;

    await this.getOrCreateConversa(norm, nomeLimpo);
    const variants = phoneMatchVariants(norm);
    await this.sql`
      UPDATE conversas_whatsapp
      SET cliente_nome = ${nomeLimpo},
          atualizado_em = NOW()
      WHERE telefone = ANY(${variants})
    `;
  }

  async setIaAtivaTelefone(
    telefone: string,
    iaAtiva: boolean,
    motivoPausa: string | null = null
  ): Promise<void> {
    const norm = normalizePhone(telefone);
    const variants = phoneMatchVariants(norm);

    await this.getOrCreateConversa(norm);

    await this.sql`
      UPDATE conversas_whatsapp
      SET ia_ativa = ${iaAtiva},
          motivo_pausa = ${iaAtiva ? null : motivoPausa},
          atualizado_em = NOW()
      WHERE telefone = ANY(${variants})
    `;

    await this.sql`
      UPDATE agendamentos
      SET ia_ativa = ${iaAtiva}
      WHERE cliente_telefone = ANY(${variants})
        AND status = 'confirmado'
    `;
  }

  async tryRegisterWebhookMessage(messageId: string): Promise<boolean> {
    if (!messageId) return true;
    const rows = await this.sql`
      INSERT INTO webhooks_processados (message_id)
      VALUES (${messageId})
      ON CONFLICT (message_id) DO NOTHING
      RETURNING message_id
    `;
    return (rows as unknown[]).length > 0;
  }

  async listLancamentosRange(
    dataInicioYMD: string,
    dataFimYMD: string
  ): Promise<LancamentoFinanceiro[]> {
    const rows = await this.sql`
      SELECT l.*,
             a.cliente_nome,
             a.servico_id,
             s.nome AS servico_nome
      FROM lancamentos_financeiros l
      LEFT JOIN agendamentos a ON a.id = l.agendamento_id
      LEFT JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE l.data >= ${dataInicioYMD}::date
        AND l.data <= ${dataFimYMD}::date
      ORDER BY l.data DESC, l.id DESC
    `;
    return (rows as Record<string, unknown>[]).map(mapLancamento);
  }

  async getLancamentoById(id: number): Promise<LancamentoFinanceiro | null> {
    const rows = await this.sql`
      SELECT l.*,
             a.cliente_nome,
             a.servico_id,
             s.nome AS servico_nome
      FROM lancamentos_financeiros l
      LEFT JOIN agendamentos a ON a.id = l.agendamento_id
      LEFT JOIN catalogo_servicos s ON s.id = a.servico_id
      WHERE l.id = ${id}
      LIMIT 1
    `;
    const list = rows as Record<string, unknown>[];
    return list.length > 0 ? mapLancamento(list[0]) : null;
  }

  async createLancamento(
    input: NovoLancamentoInput
  ): Promise<LancamentoFinanceiro> {
    const rows = await this.sql`
      INSERT INTO lancamentos_financeiros (
        tipo, descricao, valor_centavos, data, pago,
        forma_pagamento, observacao, agendamento_id
      )
      VALUES (
        ${input.tipo},
        ${input.descricao.trim()},
        ${Math.round(input.valor_centavos)},
        ${input.data}::date,
        ${input.pago ?? true},
        ${input.forma_pagamento ?? null},
        ${(input.observacao ?? "").trim()},
        ${input.agendamento_id ?? null}
      )
      RETURNING id
    `;
    const newId = Number((rows as Record<string, unknown>[])[0].id);
    const created = await this.getLancamentoById(newId);
    if (!created) throw new Error("Falha ao carregar lançamento criado.");
    return created;
  }

  async upsertLancamentoPorAgendamento(
    agendamentoId: number,
    input: Omit<NovoLancamentoInput, "agendamento_id">
  ): Promise<LancamentoFinanceiro> {
    const rows = await this.sql`
      INSERT INTO lancamentos_financeiros (
        tipo, descricao, valor_centavos, data, pago,
        forma_pagamento, observacao, agendamento_id
      )
      VALUES (
        ${input.tipo},
        ${input.descricao.trim()},
        ${Math.round(input.valor_centavos)},
        ${input.data}::date,
        ${input.pago ?? true},
        ${input.forma_pagamento ?? null},
        ${(input.observacao ?? "").trim()},
        ${agendamentoId}
      )
      ON CONFLICT (agendamento_id) WHERE agendamento_id IS NOT NULL
      DO UPDATE SET
        tipo = EXCLUDED.tipo,
        descricao = EXCLUDED.descricao,
        valor_centavos = EXCLUDED.valor_centavos,
        data = EXCLUDED.data,
        pago = EXCLUDED.pago,
        forma_pagamento = EXCLUDED.forma_pagamento,
        observacao = EXCLUDED.observacao
      RETURNING id
    `;
    const id = Number((rows as Record<string, unknown>[])[0].id);
    const saved = await this.getLancamentoById(id);
    if (!saved) throw new Error("Falha ao carregar lançamento do agendamento.");
    return saved;
  }

  async updateLancamento(
    id: number,
    patch: AtualizarLancamentoInput
  ): Promise<LancamentoFinanceiro | null> {
    const current = await this.getLancamentoById(id);
    if (!current) return null;

    const tipo = patch.tipo ?? current.tipo;
    const descricao =
      patch.descricao !== undefined ? patch.descricao.trim() : current.descricao;
    const valorCentavos =
      patch.valor_centavos !== undefined
        ? Math.round(patch.valor_centavos)
        : current.valor_centavos;
    const data = patch.data ?? current.data;
    const pago = patch.pago !== undefined ? Boolean(patch.pago) : current.pago;
    const formaPagamento =
      patch.forma_pagamento !== undefined
        ? patch.forma_pagamento
        : current.forma_pagamento;
    const observacao =
      patch.observacao !== undefined
        ? patch.observacao.trim()
        : current.observacao;

    await this.sql`
      UPDATE lancamentos_financeiros
      SET tipo = ${tipo},
          descricao = ${descricao},
          valor_centavos = ${valorCentavos},
          data = ${data}::date,
          pago = ${pago},
          forma_pagamento = ${formaPagamento},
          observacao = ${observacao}
      WHERE id = ${id}
    `;
    return await this.getLancamentoById(id);
  }

  async deleteLancamento(id: number): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM lancamentos_financeiros WHERE id = ${id} RETURNING id
    `;
    return (rows as unknown[]).length > 0;
  }

  async deleteLancamentoPorAgendamento(agendamentoId: number): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM lancamentos_financeiros WHERE agendamento_id = ${agendamentoId} RETURNING id
    `;
    return (rows as unknown[]).length > 0;
  }
}
