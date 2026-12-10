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

---

## 1. Teste Rápido Local (Preview Imediato)

Como o **Deno** já está instalado nesta máquina, você pode testar a interface pública e o painel da administradora imediatamente com banco em memória:

```powershell
cd "C:\Users\KING\Documents\IA MERCADO\espaco-romero"
deno run --allow-net --allow-read --allow-env dev-server.ts
```

- Página pública: `http://localhost:8788/`
- Painel da administradora: `http://localhost:8788/admin.html` (senha padrão local: `romero123`)

Para rodar os testes automatizados:

```powershell
deno test tests/app_test.ts
```

*(Com Node.js instalado, você também pode copiar `.dev.vars.example` para `.dev.vars`, rodar `npm install` e `npm run dev` para emular o Cloudflare Pages com Wrangler.)*

---

## 2. Configurar o Banco no Neon Postgres (Grátis)

1. Crie um projeto gratuito em [neon.tech](https://neon.tech).
2. Abra o **SQL Editor** no painel do Neon, cole todo o conteúdo de [`sql/schema.sql`](./sql/schema.sql) e clique em **Run**.
   - Isso cria as tabelas `catalogo_servicos`, `agendamentos` (com trava anti-conflito de horários), `bloqueios`, `configuracoes`, `conversas_whatsapp` e `webhooks_processados`, além de cadastrar os 7 serviços do **Espaço Romero**.
3. Copie a **Connection String** (`postgresql://...?sslmode=require`) para usar na variável `DATABASE_URL`.
4. No painel da administradora (`/admin.html` -> aba **Serviços**), confirme a duração exata de **Manutenção de alongamento** (iniciada com 120 min e sinalizada para confirmação com a dona).

---

## 3. Publicar no Cloudflare Pages (Grátis)

1. No painel da Cloudflare, vá em **Workers & Pages -> Create -> Pages** (conectado ao seu repositório Git ou via CLI `npx wrangler pages deploy public --project-name espaco-romero`).
   - **Build output directory:** `public`
2. Em **Settings -> Environment variables** do projeto Pages, cadastre como **Secrets** (nunca no código):
   - `DATABASE_URL` — string de conexão do Neon Postgres
   - `ADMIN_PASSWORD` — senha escolhida pela dona para o painel `/admin.html`
   - `GEMINI_API_KEY` — chave da API Gemini no Google Cloud
   - `WHATSAPP_VERIFY_TOKEN` — token criado por você para validar o webhook na Meta (ex: `romero-meta-2026`)
   - `WHATSAPP_ACCESS_TOKEN` — token da WhatsApp Cloud API na Meta
   - `WHATSAPP_PHONE_NUMBER_ID` — Phone Number ID do número (primeiro o de teste, depois o real)
   - `WHATSAPP_WABA_ID` — WhatsApp Business Account ID
   - `WHATSAPP_APP_SECRET` — (opcional/recomendado) App Secret do aplicativo Meta para validar `X-Hub-Signature-256`
   - `CRON_SECRET` — senha secreta para autorizar o disparo diário de lembretes

---

## 4. Testar Primeiro com o Número de Teste da Meta

1. Acesse [developers.facebook.com](https://developers.facebook.com), crie um App do tipo **Empresa (Business)** e adicione o produto **WhatsApp**.
2. Em **WhatsApp -> Configuração da API (API Setup)**:
   - Selecione o **Número de teste (Test Number)** fornecido pela Meta.
   - Copie o **Phone Number ID**, o **WhatsApp Business Account ID** e o **Token de acesso** para as variáveis do Cloudflare Pages.
   - Em **Para (To)**, adicione o **seu número pessoal de WhatsApp** como destinatário autorizado de teste (a Meta enviará um código de confirmação no seu WhatsApp).
3. Em **WhatsApp -> Configuração (Configuration) -> Webhook**:
   - **URL de callback:** `https://<seu-projeto>.pages.dev/api/whatsapp/webhook`
   - **Verificar token:** o mesmo valor salvo em `WHATSAPP_VERIFY_TOKEN`
   - Clique em **Verificar e salvar** e assine o campo **`messages`**.
4. Envie do seu WhatsApp para o número de teste da Meta os 3 cenários de validação:
   - `"quanto custa alongamento?"` -> responde `R$ 170,00` e duração `2h30` consultando `catalogo_servicos`.
   - `"quero fazer alongamento terça 14h"` -> verifica a agenda, confirma qual terça-feira (ex: `15/12`) antes de gravar, e agenda ao confirmar (ou sugere os 2 horários livres mais próximos se estiver ocupado).
   - `"quais horários livres amanhã?"` -> lista apenas horários onde o serviço inteiro cabe sem invadir almoço, bloqueio, outro agendamento ou fechamento.

---

## 5. Lembrete 1 Dia Antes e Troca para o Número Real do Salão

1. **Template de Utilidade na Meta:**
   No **Gerenciador do WhatsApp -> Modelos de mensagem**, crie um modelo na categoria **Utilidade (Utility)**, idioma `Português (BR)`, com nome `lembrete_agendamento`:
   > `Olá, {{1}}! Passando para lembrar do seu agendamento de {{2}} no Espaço Romero amanhã ({{3}}) às {{4}}. Caso precise remarcar ou cancelar, é só responder esta mensagem.`
2. **Agendamento diário grátis do lembrete:**
   Publique o worker leve em [`cron-worker/`](./cron-worker/worker.ts) (`npx wrangler deploy --config cron-worker/wrangler.toml` + `npx wrangler secret put CRON_SECRET --config cron-worker/wrangler.toml`) ou acione `POST /api/cron/lembretes` pelo botão no painel admin.
3. **Virada para o número real do Espaço Romero:**
   - Adicione o número real do salão no WhatsApp Manager da Meta e gere um **Token Permanente de Usuário do Sistema (System User)** no Meta Business Suite.
   - Atualize apenas `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID` e `WHATSAPP_ACCESS_TOKEN` nas variáveis de ambiente do Cloudflare Pages — sem alterar nenhuma linha de código.
