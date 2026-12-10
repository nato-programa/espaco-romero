export interface CronEnv {
  PAGES_APP_URL: string;
  CRON_SECRET: string;
}

export default {
  async scheduled(_event: unknown, env: CronEnv, _ctx: unknown): Promise<void> {
    const baseUrl = env.PAGES_APP_URL.replace(/\/+$/, "");
    const response = await fetch(`${baseUrl}/api/cron/lembretes`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.CRON_SECRET}`,
        "Content-Type": "application/json",
      },
    });
    const text = await response.text();
    console.log(`[cron-lembretes] status=${response.status} body=${text}`);
  },
};
