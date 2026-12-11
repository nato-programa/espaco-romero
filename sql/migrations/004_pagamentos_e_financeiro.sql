-- Migração 004 (100% aditiva): pagamentos em agendamentos e tabela lancamentos_financeiros
-- Não altera, apaga ou recria nenhuma tabela ou registro existente.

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
