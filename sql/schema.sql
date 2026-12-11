-- ============================================================================
-- Espaço Romero — Schema Postgres (Neon)
-- Execute este script no SQL Editor do Neon para criar as tabelas e dados iniciais.
-- ============================================================================

-- Extensão para impedir conflito de horário duplicado direto no banco (suportada no Neon)
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- 1. Catálogo de Serviços
CREATE TABLE IF NOT EXISTS catalogo_servicos (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL UNIQUE,
  preco_centavos INTEGER NOT NULL CHECK (preco_centavos >= 0),
  duracao_minutos INTEGER NOT NULL CHECK (duracao_minutos > 0),
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  confirmar_duracao BOOLEAN NOT NULL DEFAULT FALSE
);

-- 2. Agendamentos (1 profissional)
CREATE TABLE IF NOT EXISTS agendamentos (
  id SERIAL PRIMARY KEY,
  cliente_nome TEXT NOT NULL,
  cliente_telefone TEXT NOT NULL,
  servico_id INTEGER NOT NULL REFERENCES catalogo_servicos(id) ON DELETE RESTRICT,
  inicio TIMESTAMPTZ NOT NULL,
  fim TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmado' CHECK (status IN ('confirmado', 'cancelado', 'concluido')),
  origem TEXT NOT NULL CHECK (origem IN ('whatsapp', 'site')),
  ia_ativa BOOLEAN NOT NULL DEFAULT TRUE,
  lembrete_enviado_em TIMESTAMPTZ NULL,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agendamentos_fim_maior_inicio CHECK (fim > inicio),
  CONSTRAINT agendamentos_sem_sobreposicao EXCLUDE USING gist (
    tstzrange(inicio, fim, '[)') WITH &&
  ) WHERE (status = 'confirmado')
);

CREATE INDEX IF NOT EXISTS idx_agendamentos_inicio ON agendamentos (inicio);
CREATE INDEX IF NOT EXISTS idx_agendamentos_telefone ON agendamentos (cliente_telefone);
CREATE INDEX IF NOT EXISTS idx_agendamentos_status_inicio ON agendamentos (status, inicio);

-- 3. Bloqueios de Agenda (almoço avulso, folga, compromisso)
CREATE TABLE IF NOT EXISTS bloqueios (
  id SERIAL PRIMARY KEY,
  inicio TIMESTAMPTZ NOT NULL,
  fim TIMESTAMPTZ NOT NULL,
  motivo TEXT NOT NULL,
  CONSTRAINT bloqueios_fim_maior_inicio CHECK (fim > inicio)
);

CREATE INDEX IF NOT EXISTS idx_bloqueios_inicio ON bloqueios (inicio);

-- 4. Configurações do Salão e da Assistente (linha única id = 1)
CREATE TABLE IF NOT EXISTS configuracoes (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  horario_inicio TEXT NOT NULL DEFAULT '09:00',
  horario_fim TEXT NOT NULL DEFAULT '19:00',
  dias_funcionamento INTEGER[] NOT NULL DEFAULT '{2,3,4,5,6}', -- 0=Dom, 1=Seg, 2=Ter, 3=Qua, 4=Qui, 5=Sex, 6=Sáb
  almoco_ativo BOOLEAN NOT NULL DEFAULT TRUE,
  almoco_inicio TEXT NOT NULL DEFAULT '12:00',
  almoco_fim TEXT NOT NULL DEFAULT '13:00',
  saudacao TEXT NOT NULL DEFAULT 'Oi, tudo bem? Aqui é a assistente do Espaço Romero 💅 Como posso te ajudar hoje?',
  usar_emoji TEXT NOT NULL DEFAULT 'sim' CHECK (usar_emoji IN ('sim', 'nao')),
  nome_assistente TEXT NOT NULL DEFAULT 'Assistente do Espaço Romero',
  tom_assistente TEXT NOT NULL DEFAULT 'Simpático, acolhedor e objetivo',
  ia_ativa_global BOOLEAN NOT NULL DEFAULT TRUE
);

-- 5. Estado operacional das conversas do WhatsApp (memória curta + controle de pausa da IA)
CREATE TABLE IF NOT EXISTS conversas_whatsapp (
  telefone TEXT PRIMARY KEY,
  cliente_nome TEXT NOT NULL DEFAULT '',
  ia_ativa BOOLEAN NOT NULL DEFAULT TRUE,
  motivo_pausa TEXT NULL,
  historico JSONB NOT NULL DEFAULT '[]'::jsonb,
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Deduplicação de webhooks da Meta (evita responder 2x em retentativas da Meta)
CREATE TABLE IF NOT EXISTS webhooks_processados (
  message_id TEXT PRIMARY KEY,
  recebido_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Dados Iniciais (Seed idempotente)
-- ============================================================================

INSERT INTO configuracoes (
  id, horario_inicio, horario_fim, dias_funcionamento,
  almoco_ativo, almoco_inicio, almoco_fim,
  saudacao, usar_emoji, nome_assistente, tom_assistente, ia_ativa_global
) VALUES (
  1, '09:00', '19:00', '{2,3,4,5,6}',
  TRUE, '12:00', '13:00',
  'Oi, tudo bem? Aqui é a assistente do Espaço Romero 💅 Como posso te ajudar hoje?',
  'sim', 'Assistente do Espaço Romero', 'Simpático, acolhedor e objetivo', TRUE
) ON CONFLICT (id) DO NOTHING;

INSERT INTO catalogo_servicos (nome, preco_centavos, duracao_minutos, ativo, confirmar_duracao)
VALUES
  ('Alongamento', 17000, 150, TRUE, FALSE),
  ('Manutenção de alongamento', 11000, 120, TRUE, TRUE),
  ('Blindagem nas unhas naturais', 9000, 90, TRUE, FALSE),
  ('Plástica dos pés', 8000, 120, TRUE, FALSE),
  ('Esmaltação em gel nas unhas naturais', 7000, 90, TRUE, FALSE),
  ('Manicure pé simples', 4000, 90, TRUE, FALSE),
  ('Manicure mão simples', 3500, 90, TRUE, FALSE)
ON CONFLICT (nome) DO NOTHING;

-- ============================================================================
-- Evolução aditiva: clientes, sessões multi-procedimento, recorrência e override
-- ============================================================================

CREATE TABLE IF NOT EXISTS clientes (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL UNIQUE,
  data_nascimento DATE NULL,
  anotacoes TEXT NOT NULL DEFAULT '',
  bloqueado BOOLEAN NOT NULL DEFAULT FALSE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE clientes ADD COLUMN IF NOT EXISTS data_nascimento DATE NULL;
ALTER TABLE clientes ADD COLUMN IF NOT EXISTS anotacoes TEXT NOT NULL DEFAULT '';
ALTER TABLE clientes ADD COLUMN IF NOT EXISTS bloqueado BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_clientes_nome ON clientes (LOWER(nome));

ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS sessao_id UUID NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS serie_id UUID NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS override_bloqueio BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_agendamentos_sessao_id ON agendamentos (sessao_id) WHERE sessao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agendamentos_serie_id ON agendamentos (serie_id) WHERE serie_id IS NOT NULL;

-- ============================================================================
-- Evolução aditiva: pagamentos em agendamentos e financeiro básico
-- ============================================================================

ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS forma_pagamento TEXT NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS valor_pago_centavos INTEGER NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS pago_em TIMESTAMPTZ NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS pagamento_observacao TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS lancamentos_financeiros (
  id SERIAL PRIMARY KEY,
  tipo TEXT NOT NULL CHECK (tipo IN ('receita', 'despesa')),
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL CHECK (valor_centavos >= 0),
  data DATE NOT NULL,
  pago BOOLEAN NOT NULL DEFAULT TRUE,
  forma_pagamento TEXT NULL,
  observacao TEXT NOT NULL DEFAULT '',
  agendamento_id INTEGER NULL REFERENCES agendamentos(id) ON DELETE SET NULL,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_lancamentos_agendamento_unico
  ON lancamentos_financeiros (agendamento_id)
  WHERE agendamento_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lancamentos_data
  ON lancamentos_financeiros (data DESC, id DESC);
