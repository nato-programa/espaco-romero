export interface Env {
  DATABASE_URL: string;
  ADMIN_PASSWORD?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODELS?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_WABA_ID?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_GRAPH_VERSION?: string;
  WHATSAPP_REMINDER_TEMPLATE_NAME?: string;
  WHATSAPP_REMINDER_TEMPLATE_LANG?: string;
  WHATSAPP_REMINDER_MODE?: string; // "template" | "text"
  CRON_SECRET?: string;
  TZ_SALAO?: string;
}

export type StatusAgendamento = "confirmado" | "cancelado" | "concluido";
export type OrigemAgendamento = "whatsapp" | "site";
export type UsarEmoji = "sim" | "nao";

export interface Servico {
  id: number;
  nome: string;
  preco_centavos: number;
  duracao_minutos: number;
  ativo: boolean;
  confirmar_duracao: boolean;
}

export interface Agendamento {
  id: number;
  cliente_nome: string;
  cliente_telefone: string;
  servico_id: number;
  servico_nome?: string;
  preco_centavos?: number;
  duracao_minutos?: number;
  inicio: string; // ISO string
  fim: string; // ISO string
  status: StatusAgendamento;
  origem: OrigemAgendamento;
  ia_ativa: boolean;
  lembrete_enviado_em: string | null;
  criado_em: string;
  sessao_id: string | null;
  serie_id: string | null;
  override_bloqueio: boolean;
  forma_pagamento: string | null;
  valor_pago_centavos: number | null;
  pago_em: string | null;
  pagamento_observacao: string;
}

export type TipoLancamento = "receita" | "despesa";

export interface LancamentoFinanceiro {
  id: number;
  tipo: TipoLancamento;
  descricao: string;
  valor_centavos: number;
  data: string; // YYYY-MM-DD
  pago: boolean;
  forma_pagamento: string | null;
  observacao: string;
  agendamento_id: number | null;
  criado_em: string;
  cliente_nome?: string;
  servico_id?: number;
  servico_nome?: string;
}

export interface NovoLancamentoInput {
  tipo: TipoLancamento;
  descricao: string;
  valor_centavos: number;
  data: string; // YYYY-MM-DD
  pago?: boolean;
  forma_pagamento?: string | null;
  observacao?: string;
  agendamento_id?: number | null;
}

export interface AtualizarLancamentoInput {
  tipo?: TipoLancamento;
  descricao?: string;
  valor_centavos?: number;
  data?: string;
  pago?: boolean;
  forma_pagamento?: string | null;
  observacao?: string;
}

export interface Cliente {
  id: number;
  nome: string;
  telefone: string;
  data_nascimento: string | null; // YYYY-MM-DD ou null
  anotacoes: string;
  bloqueado: boolean;
  criado_em: string;
  atualizado_em: string;
}

export interface AtualizarClienteInput {
  nome?: string;
  telefone?: string;
  data_nascimento?: string | null;
  anotacoes?: string;
  bloqueado?: boolean;
}

export interface ClienteResumo extends Cliente {
  ultimo_atendimento: string | null;
  proximo_agendamento: string | null;
  total_atendimentos: number;
  total_realizados: number;
  total_gasto_centavos: number;
}

export interface FiltroAgendamentos {
  dataInicioIso?: string;
  dataFimIso?: string;
  cliente?: string;
  servicoId?: number;
  status?: StatusAgendamento | "pendente" | "realizado" | "todos";
  nowIso?: string;
}

export interface Bloqueio {
  id: number;
  inicio: string; // ISO string
  fim: string; // ISO string
  motivo: string;
}

export interface Configuracoes {
  horario_inicio: string; // "HH:MM"
  horario_fim: string; // "HH:MM"
  dias_funcionamento: number[]; // 0=Dom .. 6=Sáb
  almoco_ativo: boolean;
  almoco_inicio: string; // "HH:MM"
  almoco_fim: string; // "HH:MM"
  saudacao: string;
  usar_emoji: UsarEmoji;
  nome_assistente: string;
  tom_assistente: string;
  ia_ativa_global: boolean;
}

export interface MensagemHistorico {
  role: "user" | "assistant";
  text: string;
  ts: string;
  modelo?: string;
  fallback?: boolean;
}

export interface ConversaWhatsapp {
  telefone: string;
  cliente_nome: string;
  ia_ativa: boolean;
  motivo_pausa: string | null;
  historico: MensagemHistorico[];
  atualizado_em: string;
}

export interface NovoAgendamentoInput {
  cliente_nome: string;
  cliente_telefone: string;
  servico_id: number;
  inicio: string;
  fim: string;
  status?: StatusAgendamento;
  origem: OrigemAgendamento;
  ia_ativa?: boolean;
  sessao_id?: string | null;
  serie_id?: string | null;
  override_bloqueio?: boolean;
  forma_pagamento?: string | null;
  valor_pago_centavos?: number | null;
  pago_em?: string | null;
  pagamento_observacao?: string;
}

export interface AtualizarAgendamentoInput {
  cliente_nome?: string;
  cliente_telefone?: string;
  servico_id?: number;
  inicio?: string;
  fim?: string;
  status?: StatusAgendamento;
  ia_ativa?: boolean;
  lembrete_enviado_em?: string | null;
  sessao_id?: string | null;
  serie_id?: string | null;
  override_bloqueio?: boolean;
  forma_pagamento?: string | null;
  valor_pago_centavos?: number | null;
  pago_em?: string | null;
  pagamento_observacao?: string;
}

export interface SlotDisponivel {
  data: string; // YYYY-MM-DD
  dia_semana: string; // ex: "terça-feira"
  dia_semana_curto: string; // ex: "terça"
  data_br: string; // ex: "15/12/2026"
  data_curta_br: string; // ex: "15/12"
  horario: string; // HH:MM
  horario_fim: string; // HH:MM
  inicio_iso: string;
  fim_iso: string;
}

export class SlotConflictError extends Error {
  constructor(message = "Este horário não está disponível para a duração completa do serviço.") {
    super(message);
    this.name = "SlotConflictError";
  }
}

export interface Repository {
  // Serviços
  listServicos(onlyActive?: boolean): Promise<Servico[]>;
  getServicoById(id: number): Promise<Servico | null>;
  createServico(input: Omit<Servico, "id">): Promise<Servico>;
  updateServico(id: number, patch: Partial<Omit<Servico, "id">>): Promise<Servico | null>;

  // Configurações
  getConfiguracoes(): Promise<Configuracoes>;
  updateConfiguracoes(patch: Partial<Configuracoes>): Promise<Configuracoes>;

  // Agendamentos
  listAgendamentosRange(inicioIso: string, fimIso: string): Promise<Agendamento[]>;
  listAllAgendamentos(filtro?: FiltroAgendamentos): Promise<Agendamento[]>;
  listAgendamentosAtivosPorTelefone(telefone: string, aPartirDeIso: string): Promise<Agendamento[]>;
  listAgendamentosPorTelefone(telefone: string): Promise<Agendamento[]>;
  getAgendamentoById(id: number): Promise<Agendamento | null>;
  createAgendamento(input: NovoAgendamentoInput): Promise<Agendamento>;
  updateAgendamento(id: number, patch: AtualizarAgendamentoInput): Promise<Agendamento | null>;
  cancelarSerieFutura(serieId: string, aPartirDeIso: string): Promise<number>;
  listAgendamentosParaLembrete(inicioIso: string, fimIso: string): Promise<Agendamento[]>;
  marcarLembreteEnviado(id: number, enviadoEmIso: string): Promise<void>;

  // Clientes
  listClientesComResumo(nowIso: string, busca?: string): Promise<ClienteResumo[]>;
  getClienteById(id: number): Promise<Cliente | null>;
  getClienteByTelefone(telefone: string): Promise<Cliente | null>;
  upsertClienteByTelefone(telefone: string, nome: string): Promise<Cliente>;
  updateCliente(
    id: number,
    patch: AtualizarClienteInput,
    nowIso: string
  ): Promise<Cliente | null>;

  // Bloqueios
  listBloqueiosRange(inicioIso: string, fimIso: string): Promise<Bloqueio[]>;
  createBloqueio(input: Omit<Bloqueio, "id">): Promise<Bloqueio>;
  deleteBloqueio(id: number): Promise<boolean>;

  // Conversas WhatsApp & controle IA
  getOrCreateConversa(telefone: string, clienteNome?: string): Promise<ConversaWhatsapp>;
  listConversasRecentes(limit?: number): Promise<ConversaWhatsapp[]>;
  appendMensagemConversa(
    telefone: string,
    msg: MensagemHistorico,
    clienteNome?: string
  ): Promise<ConversaWhatsapp>;
  updateClienteNomeConversa(
    telefone: string,
    clienteNome: string
  ): Promise<void>;
  setIaAtivaTelefone(
    telefone: string,
    iaAtiva: boolean,
    motivoPausa?: string | null
  ): Promise<void>;

  // Deduplicação de mensagens do webhook Meta
  tryRegisterWebhookMessage(messageId: string): Promise<boolean>;

  // Financeiro básico
  listLancamentosRange(dataInicioYMD: string, dataFimYMD: string): Promise<LancamentoFinanceiro[]>;
  getLancamentoById(id: number): Promise<LancamentoFinanceiro | null>;
  createLancamento(input: NovoLancamentoInput): Promise<LancamentoFinanceiro>;
  upsertLancamentoPorAgendamento(
    agendamentoId: number,
    input: Omit<NovoLancamentoInput, "agendamento_id">
  ): Promise<LancamentoFinanceiro>;
  updateLancamento(
    id: number,
    patch: AtualizarLancamentoInput
  ): Promise<LancamentoFinanceiro | null>;
  deleteLancamento(id: number): Promise<boolean>;
  deleteLancamentoPorAgendamento(agendamentoId: number): Promise<boolean>;
}
