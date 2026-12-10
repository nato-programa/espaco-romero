# Espaço Romero — Agenda Online + Assistente WhatsApp

Aplicação web enxuta e de baixo custo para o salão **Espaço Romero** (1 profissional), composta por:
- **Página pública de agendamento** (`/`)
- **Painel da administradora** (`/admin.html`)
- **Webhook oficial do WhatsApp (Meta Cloud API)** (`/api/whatsapp/webhook`) integrado ao **Gemini Flash**
- **Lembretes 1 dia antes** via template de utilidade da Meta (`/api/cron/lembretes` + `cron-worker/`)

## Stack
- **Hospedagem:** Cloudflare Pages (plano grátis, uso comercial permitido)
- **Banco de dados:** Neon Postgres (`@neondatabase/serverless` via HTTP)
- **IA:** Gemini Flash via API (`GEMINI_API_KEY` do Google Cloud / Google AI Studio)
- **WhatsApp:** API Oficial da Meta (WhatsApp Cloud API)
