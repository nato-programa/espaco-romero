declare const Deno: {
  env: { get(key: string): string | undefined };
  readTextFile(path: string): Promise<string>;
  exit(code: number): never;
};

const connectionString =
  Deno.env.get("DATABASE_URL_UNPOOLED") || Deno.env.get("DATABASE_URL") || "";

if (!connectionString) {
  console.error("ERRO: DATABASE_URL_UNPOOLED ou DATABASE_URL não encontrada no ambiente (.env).");
  Deno.exit(1);
}

const parsedUrl = new URL(connectionString);
const sqlEndpoint = `https://${parsedUrl.hostname}/sql`;

async function runQuery(query: string): Promise<Record<string, unknown>> {
  const resp = await fetch(sqlEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Neon-Connection-String": connectionString,
    },
    body: JSON.stringify({ query, params: [] }),
  });

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${text}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

const rawSql = await Deno.readTextFile("./sql/schema.sql");
const withoutComments = rawSql
  .split(/\r?\n/)
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");

const statements = withoutComments
  .split(";")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

console.log(`Aplicando ${statements.length} comandos SQL de sql/schema.sql no Neon...`);

for (let i = 0; i < statements.length; i++) {
  const stmt = statements[i];
  const preview = stmt.split(/\s+/).slice(0, 5).join(" ");
  await runQuery(stmt);
  console.log(`  [${i + 1}/${statements.length}] OK: ${preview}...`);
}

const tablesRes = await runQuery(
  "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
);
const servicesRes = await runQuery(
  "SELECT id, nome, preco_centavos, duracao_minutos, confirmar_duracao FROM catalogo_servicos ORDER BY id"
);

console.log("\nTabelas criadas:", tablesRes.rows);
console.log("Serviços cadastrados:", servicesRes.rows);
console.log("\nMigração concluída com sucesso!");
