-- Migração 003 (100% aditiva): campos da ficha do cliente
-- Adiciona data_nascimento, anotacoes e bloqueado em clientes sem alterar tabelas/linhas existentes.

ALTER TABLE clientes ADD COLUMN IF NOT EXISTS data_nascimento DATE NULL;
ALTER TABLE clientes ADD COLUMN IF NOT EXISTS anotacoes TEXT NOT NULL DEFAULT '';
ALTER TABLE clientes ADD COLUMN IF NOT EXISTS bloqueado BOOLEAN NOT NULL DEFAULT FALSE;
