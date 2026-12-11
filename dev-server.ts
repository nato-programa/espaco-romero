import { InMemoryRepository } from "./src/db-memory.ts";
import { NeonRepository } from "./src/db-neon.ts";
import { handleApiRequest } from "./src/router.ts";
import { Env, Repository } from "./src/types.ts";

declare const Deno: {
  env: { get(key: string): string | undefined };
  readFile(path: string): Promise<Uint8Array>;
  serve(
    opts: { port: number },
    handler: (req: Request) => Promise<Response>
  ): void;
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const env: Env = {
  DATABASE_URL: Deno.env.get("DATABASE_URL") || "",
  ADMIN_PASSWORD: Deno.env.get("ADMIN_PASSWORD") || "romero123",
  GEMINI_API_KEY: Deno.env.get("GEMINI_API_KEY") || "",
  GEMINI_MODEL: Deno.env.get("GEMINI_MODEL") || "gemini-3.5-flash-lite",
  GEMINI_FALLBACK_MODELS:
    Deno.env.get("GEMINI_FALLBACK_MODELS") ||
    "gemini-3.8-flash,gemini-4-hydrogen",
  WHATSAPP_VERIFY_TOKEN:
    Deno.env.get("WHATSAPP_VERIFY_TOKEN") || "espaco-romero-verify",
  WHATSAPP_ACCESS_TOKEN: Deno.env.get("WHATSAPP_ACCESS_TOKEN") || "",
  WHATSAPP_PHONE_NUMBER_ID: Deno.env.get("WHATSAPP_PHONE_NUMBER_ID") || "",
  WHATSAPP_WABA_ID: Deno.env.get("WHATSAPP_WABA_ID") || "",
  WHATSAPP_APP_SECRET: Deno.env.get("WHATSAPP_APP_SECRET") || "",
  CRON_SECRET: Deno.env.get("CRON_SECRET") || "cron-local-secret",
};

const repo: Repository = env.DATABASE_URL
  ? new NeonRepository(env.DATABASE_URL)
  : new InMemoryRepository();
const port = Number(Deno.env.get("PORT") || "8788");

console.log(`\n💅 Espaço Romero (Preview Local) rodando em http://localhost:${port}`);
console.log(`   - Banco ativo:    ${env.DATABASE_URL ? "Neon Postgres conectado (.env)" : "Memória local"}`);
console.log(`   - Página pública: http://localhost:${port}/`);
console.log(`   - Painel admin:   http://localhost:${port}/admin.html (senha padrão: ${env.ADMIN_PASSWORD})\n`);

Deno.serve({ port }, async (req: Request) => {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/api/")) {
    return await handleApiRequest(req, { env, repo });
  }

  let relPath = url.pathname === "/" ? "/index.html" : url.pathname;
  if (relPath === "/admin") relPath = "/admin.html";
  if (relPath.includes("..")) {
    return new Response("Forbidden", { status: 403 });
  }

  try {
    const fileBytes = await Deno.readFile(`./public${relPath}`);
    const ext = relPath.slice(relPath.lastIndexOf("."));
    return new Response(fileBytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      },
    });
  } catch {
    return new Response("Página não encontrada", { status: 404 });
  }
});
