import { normalizePhone, phoneMatchVariants } from "./scheduling.ts";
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
} from "./types.ts";

export class InMemoryRepository implements Repository {
  private servicos: Servico[] = [
    { id: 1, nome: "Alongamento", preco_centavos: 17000, duracao_minutos: 150, ativo: true, confirmar_duracao: false },
    { id: 2, nome: "Manutenção de alongamento", preco_centavos: 11000, duracao_minutos: 120, ativo: true, confirmar_duracao: true },
    { id: 3, nome: "Blindagem nas unhas naturais", preco_centavos: 9000, duracao_minutos: 90, ativo: true, confirmar_duracao: false },
    { id: 4, nome: "Plástica dos pés", preco_centavos: 8000, duracao_minutos: 120, ativo: true, confirmar_duracao: false },
    { id: 5, nome: "Esmaltação em gel nas unhas naturais", preco_centavos: 7000, duracao_minutos: 90, ativo: true, confirmar_duracao: false },
    { id: 6, nome: "Manicure pé simples", preco_centavos: 4000, duracao_minutos: 90, ativo: true, confirmar_duracao: false },
    { id: 7, nome: "Manicure mão simples", preco_centavos: 3500, duracao_minutos: 90, ativo: true, confirmar_duracao: false },
  ];

  private configuracoes: Configuracoes = {
    horario_inicio: "09:00",
    horario_fim: "19:00",
    dias_funcionamento: [2, 3, 4, 5, 6],
    almoco_ativo: true,
    almoco_inicio: "12:00",
    almoco_fim: "13:00",
    saudacao: "Oi, tudo bem? Aqui é a assistente do Espaço Romero 💅 Como posso te ajudar hoje?",
    usar_emoji: "sim",
    nome_assistente: "Assistente do Espaço Romero",
    tom_assistente: "Simpático, acolhedor e objetivo",
    ia_ativa_global: true,
  };

  private agendamentos: Agendamento[] = [];
  private clientes: Cliente[] = [];
  private bloqueios: Bloqueio[] = [];
  private lancamentos: LancamentoFinanceiro[] = [];
  private conversas = new Map<string, ConversaWhatsapp>();
  private webhooks = new Set<string>();

  private nextServicoId = 8;
  private nextAgendamentoId = 1;
  private nextClienteId = 1;
  private nextBloqueioId = 1;
  private nextLancamentoId = 1;

  private hydrateAgendamento(ag: Agendamento): Agendamento {
    const srv = this.servicos.find((s) => s.id === ag.servico_id);
    return {
      ...ag,
      servico_nome: srv?.nome,
      preco_centavos: srv?.preco_centavos,
      duracao_minutos: srv?.duracao_minutos,
    };
  }

  async listServicos(onlyActive = false): Promise<Servico[]> {
    const list = onlyActive
      ? this.servicos.filter((s) => s.ativo)
      : [...this.servicos];
    return list
      .sort((a, b) => b.preco_centavos - a.preco_centavos || a.id - b.id)
      .map((s) => ({ ...s }));
  }

  async getServicoById(id: number): Promise<Servico | null> {
    const found = this.servicos.find((s) => s.id === id);
    return found ? { ...found } : null;
  }

  async createServico(input: Omit<Servico, "id">): Promise<Servico> {
    const created: Servico = { ...input, id: this.nextServicoId++ };
    this.servicos.push(created);
    return { ...created };
  }

  async updateServico(
    id: number,
    patch: Partial<Omit<Servico, "id">>
  ): Promise<Servico | null> {
    const idx = this.servicos.findIndex((s) => s.id === id);
    if (idx === -1) return null;
    const current = this.servicos[idx];
    const updated: Servico = {
      ...current,
      ...patch,
      id,
      confirmar_duracao:
        patch.confirmar_duracao !== undefined
          ? patch.confirmar_duracao
          : patch.duracao_minutos !== undefined
          ? false
          : current.confirmar_duracao,
    };
    this.servicos[idx] = updated;
    return { ...updated };
  }

  async getConfiguracoes(): Promise<Configuracoes> {
    return {
      ...this.configuracoes,
      dias_funcionamento: [...this.configuracoes.dias_funcionamento],
    };
  }

  async updateConfiguracoes(patch: Partial<Configuracoes>): Promise<Configuracoes> {
    this.configuracoes = {
      ...this.configuracoes,
      ...patch,
      dias_funcionamento: patch.dias_funcionamento
        ? [...patch.dias_funcionamento]
        : [...this.configuracoes.dias_funcionamento],
    };
    return await this.getConfiguracoes();
  }

  async listAgendamentosRange(inicioIso: string, fimIso: string): Promise<Agendamento[]> {
    const startMs = Date.parse(inicioIso);
    const endMs = Date.parse(fimIso);
    return this.agendamentos
      .filter((a) => Date.parse(a.fim) > startMs && Date.parse(a.inicio) < endMs)
      .sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio))
      .map((a) => this.hydrateAgendamento(a));
  }

  async listAllAgendamentos(filtro?: FiltroAgendamentos): Promise<Agendamento[]> {
    const all = [...this.agendamentos]
      .sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio))
      .map((a) => this.hydrateAgendamento(a));

    if (!filtro) return all;
    const nowMs = Date.parse(filtro.nowIso || new Date().toISOString());
    const startMs = filtro.dataInicioIso ? Date.parse(filtro.dataInicioIso) : null;
    const endMs = filtro.dataFimIso ? Date.parse(filtro.dataFimIso) : null;
    const termo = (filtro.cliente ?? "").trim().toLowerCase();
    const termoDigits = termo.replace(/\D+/g, "");
    const variants =
      termoDigits.length >= 8 ? new Set(phoneMatchVariants(termoDigits)) : null;

    return all.filter((a) => {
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
      if (termo) {
        const matchNome = a.cliente_nome.toLowerCase().includes(termo);
        const normTel = normalizePhone(a.cliente_telefone);
        const matchTel =
          termoDigits.length > 0 &&
          (a.cliente_telefone.includes(termoDigits) ||
            normTel.includes(termoDigits) ||
            Boolean(variants && variants.has(normTel)));
        if (!matchNome && !matchTel) return false;
      }
      return true;
    });
  }

  async listAgendamentosPorTelefone(telefone: string): Promise<Agendamento[]> {
    const variants = new Set(phoneMatchVariants(telefone));
    return this.agendamentos
      .filter((a) => variants.has(a.cliente_telefone))
      .sort((a, b) => Date.parse(b.inicio) - Date.parse(a.inicio))
      .map((a) => this.hydrateAgendamento(a));
  }

  async listAgendamentosAtivosPorTelefone(
    telefone: string,
    aPartirDeIso: string
  ): Promise<Agendamento[]> {
    const variants = new Set(phoneMatchVariants(telefone));
    const minMs = Date.parse(aPartirDeIso);
    return this.agendamentos
      .filter(
        (a) =>
          variants.has(a.cliente_telefone) &&
          a.status === "confirmado" &&
          Date.parse(a.inicio) >= minMs
      )
      .sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio))
      .map((a) => this.hydrateAgendamento(a));
  }

  async getAgendamentoById(id: number): Promise<Agendamento | null> {
    const found = this.agendamentos.find((a) => a.id === id);
    return found ? this.hydrateAgendamento(found) : null;
  }

  async createAgendamento(input: NovoAgendamentoInput): Promise<Agendamento> {
    const tel = normalizePhone(input.cliente_telefone);
    const status = input.status ?? "confirmado";
    const startMs = Date.parse(input.inicio);
    const endMs = Date.parse(input.fim);

    if (status === "confirmado") {
      const conflict = this.agendamentos.some(
        (a) =>
          a.status === "confirmado" &&
          Date.parse(a.inicio) < endMs &&
          Date.parse(a.fim) > startMs
      );
      if (conflict) throw new SlotConflictError();
    }

    const created: Agendamento = {
      id: this.nextAgendamentoId++,
      cliente_nome: input.cliente_nome.trim(),
      cliente_telefone: tel,
      servico_id: input.servico_id,
      inicio: new Date(startMs).toISOString(),
      fim: new Date(endMs).toISOString(),
      status,
      origem: input.origem,
      ia_ativa: input.ia_ativa ?? true,
      lembrete_enviado_em: null,
      criado_em: new Date().toISOString(),
      sessao_id: input.sessao_id ?? null,
      serie_id: input.serie_id ?? null,
      override_bloqueio: Boolean(input.override_bloqueio ?? false),
      forma_pagamento: null,
      valor_pago_centavos: null,
      pago_em: null,
      pagamento_observacao: "",
    };
    this.agendamentos.push(created);

    if (tel && tel !== "00000000000" && created.cliente_nome) {
      await this.upsertClienteByTelefone(tel, created.cliente_nome);
    }

    return this.hydrateAgendamento(created);
  }

  /**
   * Utilitário de teste que insere um agendamento legado (antes da tabela clientes existir)
   * para testar a migração aditiva de clientes exatamente como no banco Neon.
   */
  seedLegacyAgendamentoForMigrationTest(input: NovoAgendamentoInput): Agendamento {
    const tel = normalizePhone(input.cliente_telefone);
    const created: Agendamento = {
      id: this.nextAgendamentoId++,
      cliente_nome: input.cliente_nome.trim(),
      cliente_telefone: tel,
      servico_id: input.servico_id,
      inicio: new Date(Date.parse(input.inicio)).toISOString(),
      fim: new Date(Date.parse(input.fim)).toISOString(),
      status: input.status ?? "confirmado",
      origem: input.origem,
      ia_ativa: input.ia_ativa ?? true,
      lembrete_enviado_em: null,
      criado_em: new Date().toISOString(),
      sessao_id: input.sessao_id ?? null,
      serie_id: input.serie_id ?? null,
      override_bloqueio: Boolean(input.override_bloqueio ?? false),
      forma_pagamento: null,
      valor_pago_centavos: null,
      pago_em: null,
      pagamento_observacao: "",
    };
    this.agendamentos.push(created);
    return this.hydrateAgendamento(created);
  }

  /**
   * Replica exatamente a lógica SQL de migração de clientes (`MODE()` por telefone,
   * preferindo nome mais completo de conversas_whatsapp, nunca fundindo por nome).
   */
  async backfillClientesFromAgendamentos(): Promise<number> {
    const porTelefone = new Map<string, string[]>();
    for (const a of this.agendamentos) {
      if (!a.cliente_telefone.trim()) continue;
      const list = porTelefone.get(a.cliente_telefone) ?? [];
      list.push(a.cliente_nome.trim());
      porTelefone.set(a.cliente_telefone, list);
    }

    let criados = 0;
    for (const [tel, nomes] of porTelefone.entries()) {
      const existing = await this.getClienteByTelefone(tel);
      if (existing) continue;

      // MODE() WITHIN GROUP (ORDER BY nome)
      const counts = new Map<string, number>();
      for (const n of nomes) counts.set(n, (counts.get(n) ?? 0) + 1);
      const sorted = Array.from(counts.entries()).sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
      );
      let nomeEscolhido = sorted[0][0];

      const conv = this.conversas.get(tel);
      if (
        conv?.cliente_nome &&
        conv.cliente_nome.trim().length > nomeEscolhido.length
      ) {
        nomeEscolhido = conv.cliente_nome.trim();
      }

      this.clientes.push({
        id: this.nextClienteId++,
        nome: nomeEscolhido,
        telefone: tel,
        data_nascimento: null,
        anotacoes: "",
        bloqueado: false,
        criado_em: new Date().toISOString(),
        atualizado_em: new Date().toISOString(),
      });
      criados++;
    }
    return criados;
  }

  async updateAgendamento(
    id: number,
    patch: AtualizarAgendamentoInput
  ): Promise<Agendamento | null> {
    const idx = this.agendamentos.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const current = this.agendamentos[idx];

    const inicio = patch.inicio ?? current.inicio;
    const fim = patch.fim ?? current.fim;
    const status = patch.status ?? current.status;
    const startMs = Date.parse(inicio);
    const endMs = Date.parse(fim);

    if (status === "confirmado") {
      const conflict = this.agendamentos.some(
        (a) =>
          a.id !== id &&
          a.status === "confirmado" &&
          Date.parse(a.inicio) < endMs &&
          Date.parse(a.fim) > startMs
      );
      if (conflict) throw new SlotConflictError();
    }

    const clienteTelefone =
      patch.cliente_telefone !== undefined
        ? normalizePhone(patch.cliente_telefone)
        : current.cliente_telefone;

    const updated: Agendamento = {
      ...current,
      cliente_nome:
        patch.cliente_nome !== undefined
          ? patch.cliente_nome.trim()
          : current.cliente_nome,
      cliente_telefone: clienteTelefone,
      servico_id: patch.servico_id ?? current.servico_id,
      inicio: new Date(startMs).toISOString(),
      fim: new Date(endMs).toISOString(),
      status,
      ia_ativa: patch.ia_ativa ?? current.ia_ativa,
      lembrete_enviado_em:
        patch.lembrete_enviado_em !== undefined
          ? patch.lembrete_enviado_em
          : patch.inicio && patch.inicio !== current.inicio
          ? null
          : current.lembrete_enviado_em,
      sessao_id: patch.sessao_id !== undefined ? patch.sessao_id : current.sessao_id,
      serie_id: patch.serie_id !== undefined ? patch.serie_id : current.serie_id,
      override_bloqueio:
        patch.override_bloqueio !== undefined
          ? patch.override_bloqueio
          : current.override_bloqueio,
      forma_pagamento:
        patch.forma_pagamento !== undefined
          ? patch.forma_pagamento
          : current.forma_pagamento,
      valor_pago_centavos:
        patch.valor_pago_centavos !== undefined
          ? patch.valor_pago_centavos
          : current.valor_pago_centavos,
      pago_em: patch.pago_em !== undefined ? patch.pago_em : current.pago_em,
      pagamento_observacao:
        patch.pagamento_observacao !== undefined
          ? patch.pagamento_observacao
          : current.pagamento_observacao,
    };

    this.agendamentos[idx] = updated;

    if (patch.ia_ativa !== undefined && clienteTelefone) {
      await this.setIaAtivaTelefone(
        clienteTelefone,
        patch.ia_ativa,
        patch.ia_ativa ? null : "Pausado pela administradora"
      );
    }

    return this.hydrateAgendamento(updated);
  }

  async cancelarSerieFutura(serieId: string, aPartirDeIso: string): Promise<number> {
    const minMs = Date.parse(aPartirDeIso);
    let cancelados = 0;
    for (const a of this.agendamentos) {
      if (
        a.serie_id === serieId &&
        a.status === "confirmado" &&
        Date.parse(a.inicio) > minMs
      ) {
        a.status = "cancelado";
        cancelados++;
      }
    }
    return cancelados;
  }

  async listClientesComResumo(nowIso: string, busca?: string): Promise<ClienteResumo[]> {
    const nowMs = Date.parse(nowIso);
    const termo = (busca ?? "").trim().toLowerCase();
    const termoDigits = termo.replace(/\D+/g, "");
    const allAgs = this.agendamentos.map((a) => this.hydrateAgendamento(a));

    const resumos: ClienteResumo[] = [];
    for (const c of this.clientes) {
      if (termo) {
        const matchNome = c.nome.toLowerCase().includes(termo);
        const matchTel = termoDigits.length > 0 && c.telefone.includes(termoDigits);
        if (!matchNome && !matchTel) continue;
      }

      const variants = new Set(phoneMatchVariants(c.telefone));
      variants.add(c.telefone);

      let ultimoAtendimento: string | null = null;
      let proximoAgendamento: string | null = null;
      let totalAtendimentos = 0;
      let totalRealizados = 0;
      let totalGastoCentavos = 0;

      for (const a of allAgs) {
        if (!variants.has(a.cliente_telefone)) continue;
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

  async getClienteById(id: number): Promise<Cliente | null> {
    const found = this.clientes.find((c) => c.id === id);
    return found ? { ...found } : null;
  }

  async getClienteByTelefone(telefone: string): Promise<Cliente | null> {
    const variants = new Set(phoneMatchVariants(telefone));
    const found = this.clientes.find((c) => variants.has(c.telefone));
    return found ? { ...found } : null;
  }

  async upsertClienteByTelefone(telefone: string, nome: string): Promise<Cliente> {
    const norm = normalizePhone(telefone);
    const nomeLimpo = nome.trim();
    const existente = await this.getClienteByTelefone(norm);
    if (existente) {
      const stored = this.clientes.find((c) => c.id === existente.id)!;
      if (nomeLimpo && (!stored.nome || stored.nome.length < 2)) {
        stored.nome = nomeLimpo;
        stored.atualizado_em = new Date().toISOString();
      }
      return { ...stored };
    }

    const created: Cliente = {
      id: this.nextClienteId++,
      nome: nomeLimpo || "Cliente",
      telefone: norm,
      data_nascimento: null,
      anotacoes: "",
      bloqueado: false,
      criado_em: new Date().toISOString(),
      atualizado_em: new Date().toISOString(),
    };
    this.clientes.push(created);
    return { ...created };
  }

  async updateCliente(
    id: number,
    patch: AtualizarClienteInput,
    nowIso: string
  ): Promise<Cliente | null> {
    const idx = this.clientes.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const atual = this.clientes[idx];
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

    if (novoTel !== atual.telefone) {
      const outro = await this.getClienteByTelefone(novoTel);
      if (outro && outro.id !== id) {
        throw new Error("Já existe outro cliente cadastrado com esse telefone.");
      }
    }

    const oldVariants = new Set(phoneMatchVariants(atual.telefone));
    const nowMs = Date.parse(nowIso);

    this.clientes[idx] = {
      ...atual,
      nome: novoNome,
      telefone: novoTel,
      data_nascimento: novaDataNasc,
      anotacoes: novasAnotacoes,
      bloqueado: novoBloqueado,
      atualizado_em: new Date().toISOString(),
    };

    // Atualiza apenas agendamentos futuros se nome ou telefone mudou
    if (novoNome !== atual.nome || novoTel !== atual.telefone) {
      for (const a of this.agendamentos) {
        if (
          oldVariants.has(a.cliente_telefone) &&
          a.status === "confirmado" &&
          Date.parse(a.inicio) >= nowMs
        ) {
          a.cliente_nome = novoNome;
          a.cliente_telefone = novoTel;
        }
      }
    }

    return { ...this.clientes[idx] };
  }

  async listAgendamentosParaLembrete(
    inicioIso: string,
    fimIso: string
  ): Promise<Agendamento[]> {
    const startMs = Date.parse(inicioIso);
    const endMs = Date.parse(fimIso);
    return this.agendamentos
      .filter(
        (a) =>
          a.status === "confirmado" &&
          a.lembrete_enviado_em === null &&
          Date.parse(a.inicio) >= startMs &&
          Date.parse(a.inicio) < endMs
      )
      .sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio))
      .map((a) => this.hydrateAgendamento(a));
  }

  async marcarLembreteEnviado(id: number, enviadoEmIso: string): Promise<void> {
    const ag = this.agendamentos.find((a) => a.id === id);
    if (ag) ag.lembrete_enviado_em = enviadoEmIso;
  }

  async listBloqueiosRange(inicioIso: string, fimIso: string): Promise<Bloqueio[]> {
    const startMs = Date.parse(inicioIso);
    const endMs = Date.parse(fimIso);
    return this.bloqueios
      .filter((b) => Date.parse(b.fim) > startMs && Date.parse(b.inicio) < endMs)
      .sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio))
      .map((b) => ({ ...b }));
  }

  async createBloqueio(input: Omit<Bloqueio, "id">): Promise<Bloqueio> {
    const created: Bloqueio = {
      id: this.nextBloqueioId++,
      inicio: new Date(Date.parse(input.inicio)).toISOString(),
      fim: new Date(Date.parse(input.fim)).toISOString(),
      motivo: input.motivo.trim(),
    };
    this.bloqueios.push(created);
    return { ...created };
  }

  async deleteBloqueio(id: number): Promise<boolean> {
    const before = this.bloqueios.length;
    this.bloqueios = this.bloqueios.filter((b) => b.id !== id);
    return this.bloqueios.length < before;
  }

  async getOrCreateConversa(
    telefone: string,
    clienteNome = ""
  ): Promise<ConversaWhatsapp> {
    const norm = normalizePhone(telefone);
    const variants = phoneMatchVariants(norm);
    for (const v of variants) {
      const existing = this.conversas.get(v);
      if (existing) {
        if (clienteNome && !existing.cliente_nome) {
          existing.cliente_nome = clienteNome;
          existing.atualizado_em = new Date().toISOString();
        }
        return { ...existing, historico: [...existing.historico] };
      }
    }
    const created: ConversaWhatsapp = {
      telefone: norm,
      cliente_nome: clienteNome,
      ia_ativa: true,
      motivo_pausa: null,
      historico: [],
      atualizado_em: new Date().toISOString(),
    };
    this.conversas.set(norm, created);
    return { ...created, historico: [] };
  }

  async listConversasRecentes(limit = 30): Promise<ConversaWhatsapp[]> {
    return Array.from(this.conversas.values())
      .sort((a, b) => {
        if (a.ia_ativa !== b.ia_ativa) return a.ia_ativa ? 1 : -1;
        return Date.parse(b.atualizado_em) - Date.parse(a.atualizado_em);
      })
      .slice(0, limit)
      .map((c) => ({ ...c, historico: [...c.historico] }));
  }

  async appendMensagemConversa(
    telefone: string,
    msg: MensagemHistorico,
    clienteNome = ""
  ): Promise<ConversaWhatsapp> {
    const conv = await this.getOrCreateConversa(telefone, clienteNome);
    const stored = this.conversas.get(conv.telefone)!;
    stored.historico = [...stored.historico, msg].slice(-14);
    if (clienteNome) stored.cliente_nome = clienteNome;
    stored.atualizado_em = new Date().toISOString();
    return { ...stored, historico: [...stored.historico] };
  }

  async updateClienteNomeConversa(
    telefone: string,
    clienteNome: string
  ): Promise<void> {
    const norm = normalizePhone(telefone);
    const nomeLimpo = clienteNome.trim();
    if (!norm || !nomeLimpo) return;

    const conv = await this.getOrCreateConversa(norm, nomeLimpo);
    const variants = new Set(phoneMatchVariants(norm));
    variants.add(conv.telefone);

    for (const v of variants) {
      const item = this.conversas.get(v);
      if (item) {
        item.cliente_nome = nomeLimpo;
        item.atualizado_em = new Date().toISOString();
      }
    }
  }

  async setIaAtivaTelefone(
    telefone: string,
    iaAtiva: boolean,
    motivoPausa: string | null = null
  ): Promise<void> {
    const norm = normalizePhone(telefone);
    const variants = new Set(phoneMatchVariants(norm));
    await this.getOrCreateConversa(norm);
    for (const v of variants) {
      const conv = this.conversas.get(v);
      if (conv) {
        conv.ia_ativa = iaAtiva;
        conv.motivo_pausa = iaAtiva ? null : motivoPausa;
        conv.atualizado_em = new Date().toISOString();
      }
    }
    for (const ag of this.agendamentos) {
      if (variants.has(ag.cliente_telefone) && ag.status === "confirmado") {
        ag.ia_ativa = iaAtiva;
      }
    }
  }

  async tryRegisterWebhookMessage(messageId: string): Promise<boolean> {
    if (!messageId) return true;
    if (this.webhooks.has(messageId)) return false;
    this.webhooks.add(messageId);
    return true;
  }

  private hydrateLancamento(l: LancamentoFinanceiro): LancamentoFinanceiro {
    if (!l.agendamento_id) return { ...l };
    const ag = this.agendamentos.find((a) => a.id === l.agendamento_id);
    const srv = ag ? this.servicos.find((s) => s.id === ag.servico_id) : undefined;
    return {
      ...l,
      cliente_nome: ag?.cliente_nome,
      servico_nome: srv?.nome,
    };
  }

  async listLancamentosRange(
    dataInicioYMD: string,
    dataFimYMD: string
  ): Promise<LancamentoFinanceiro[]> {
    return this.lancamentos
      .filter((l) => l.data >= dataInicioYMD && l.data <= dataFimYMD)
      .sort((a, b) => b.data.localeCompare(a.data) || b.id - a.id)
      .map((l) => this.hydrateLancamento(l));
  }

  async getLancamentoById(id: number): Promise<LancamentoFinanceiro | null> {
    const found = this.lancamentos.find((l) => l.id === id);
    return found ? this.hydrateLancamento(found) : null;
  }

  async createLancamento(
    input: NovoLancamentoInput
  ): Promise<LancamentoFinanceiro> {
    const created: LancamentoFinanceiro = {
      id: this.nextLancamentoId++,
      tipo: input.tipo,
      descricao: input.descricao.trim(),
      valor_centavos: Math.round(input.valor_centavos),
      data: input.data,
      pago: input.pago ?? true,
      forma_pagamento: input.forma_pagamento ?? null,
      observacao: (input.observacao ?? "").trim(),
      agendamento_id: input.agendamento_id ?? null,
      criado_em: new Date().toISOString(),
    };
    this.lancamentos.push(created);
    return this.hydrateLancamento(created);
  }

  async upsertLancamentoPorAgendamento(
    agendamentoId: number,
    input: Omit<NovoLancamentoInput, "agendamento_id">
  ): Promise<LancamentoFinanceiro> {
    const idx = this.lancamentos.findIndex(
      (l) => l.agendamento_id === agendamentoId
    );
    if (idx !== -1) {
      this.lancamentos[idx] = {
        ...this.lancamentos[idx],
        tipo: input.tipo,
        descricao: input.descricao.trim(),
        valor_centavos: Math.round(input.valor_centavos),
        data: input.data,
        pago: input.pago ?? true,
        forma_pagamento: input.forma_pagamento ?? null,
        observacao: (input.observacao ?? "").trim(),
      };
      return this.hydrateLancamento(this.lancamentos[idx]);
    }
    return this.createLancamento({ ...input, agendamento_id: agendamentoId });
  }

  async updateLancamento(
    id: number,
    patch: AtualizarLancamentoInput
  ): Promise<LancamentoFinanceiro | null> {
    const idx = this.lancamentos.findIndex((l) => l.id === id);
    if (idx === -1) return null;
    const cur = this.lancamentos[idx];
    this.lancamentos[idx] = {
      ...cur,
      tipo: patch.tipo ?? cur.tipo,
      descricao:
        patch.descricao !== undefined ? patch.descricao.trim() : cur.descricao,
      valor_centavos:
        patch.valor_centavos !== undefined
          ? Math.round(patch.valor_centavos)
          : cur.valor_centavos,
      data: patch.data ?? cur.data,
      pago: patch.pago !== undefined ? Boolean(patch.pago) : cur.pago,
      forma_pagamento:
        patch.forma_pagamento !== undefined
          ? patch.forma_pagamento
          : cur.forma_pagamento,
      observacao:
        patch.observacao !== undefined
          ? patch.observacao.trim()
          : cur.observacao,
    };
    return this.hydrateLancamento(this.lancamentos[idx]);
  }

  async deleteLancamento(id: number): Promise<boolean> {
    const before = this.lancamentos.length;
    this.lancamentos = this.lancamentos.filter((l) => l.id !== id);
    return this.lancamentos.length < before;
  }

  async deleteLancamentoPorAgendamento(agendamentoId: number): Promise<boolean> {
    const before = this.lancamentos.length;
    this.lancamentos = this.lancamentos.filter(
      (l) => l.agendamento_id !== agendamentoId
    );
    return this.lancamentos.length < before;
  }
}
