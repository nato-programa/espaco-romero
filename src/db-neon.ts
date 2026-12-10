import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { normalizePhone, phoneMatchVariants } from "./scheduling.ts";
import {
  Agendamento,
  AtualizarAgendamentoInput,
  Bloqueio,
  Configuracoes,
  ConversaWhatsapp,
  MensagemHistorico,
  NovoAgendamentoInput,
  Repository,
  Servico,
  SlotConflictError,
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
  };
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
          inicio, fim, status, origem, ia_ativa
        )
        VALUES (
          ${input.cliente_nome.trim()}, ${tel}, ${input.servico_id},
          ${input.inicio}::timestamptz, ${input.fim}::timestamptz,
          ${status}, ${input.origem}, ${iaAtiva}
        )
        RETURNING id
      `;
      const newId = Number((inserted as Record<string, unknown>[])[0].id);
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
            lembrete_enviado_em = ${lembreteEnviado}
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
}
