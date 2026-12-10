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
  private bloqueios: Bloqueio[] = [];
  private conversas = new Map<string, ConversaWhatsapp>();
  private webhooks = new Set<string>();

  private nextServicoId = 8;
  private nextAgendamentoId = 1;
  private nextBloqueioId = 1;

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
    };
    this.agendamentos.push(created);
    return this.hydrateAgendamento(created);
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
}
