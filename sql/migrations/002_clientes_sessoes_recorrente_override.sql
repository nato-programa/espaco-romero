-- ============================================================================
-- Espaço Romero — Migração 002 (100% ADITIVA, sem alterar ou apagar dados)
-- Adiciona: tabela clientes, sessao_id, serie_id e override_bloqueio
-- ============================================================================

-- 1. Tabela de Clientes (chave única por telefone; nunca fundir por nome)
CREATE TABLE IF NOT EXISTS clientes (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL UNIQUE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clientes_nome ON clientes (LOWER(nome));

-- 2. Colunas aditivas em agendamentos (preserva todos os registros existentes intactos)
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS sessao_id UUID NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS serie_id UUID NULL;
ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS override_bloqueio BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_agendamentos_sessao_id ON agendamentos (sessao_id) WHERE sessao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agendamentos_serie_id ON agendamentos (serie_id) WHERE serie_id IS NOT NULL;

-- 3. Preenchimento inicial idempotente de clientes a partir de agendamentos (e nome mais completo de conversas_whatsapp)
INSERT INTO clientes (nome, telefone, criado_em, atualizado_em)
SELECT
  CASE
    WHEN cw.cliente_nome IS NOT NULL
      AND LENGTH(TRIM(cw.cliente_nome)) > LENGTH(TRIM(agg.nome_freq))
      AND LOWER(TRIM(cw.cliente_nome)) NOT IN ('cliente', 'cliente whatsapp', 'cliente teste', 'test', 'test user')
    THEN TRIM(cw.cliente_nome)
    ELSE TRIM(agg.nome_freq)
  END AS nome,
  agg.cliente_telefone AS telefone,
  agg.primeiro_criado AS criado_em,
  NOW() AS atualizado_em
FROM (
  SELECT
    cliente_telefone,
    MODE() WITHIN GROUP (ORDER BY TRIM(cliente_nome)) AS nome_freq,
    MIN(criado_em) AS primeiro_criado
  FROM agendamentos
  WHERE TRIM(cliente_telefone) <> ''
  GROUP BY cliente_telefone
) agg
LEFT JOIN conversas_whatsapp cw ON cw.telefone = agg.cliente_telefone
ON CONFLICT (telefone) DO NOTHING;
