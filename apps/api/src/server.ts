import { createApp } from "./app.js";
import { config } from "./config.js";
import { migrate } from "./db/migrate.js";
import { closePool } from "./db/pool.js";
import { startWorker, stopWorker } from "./ingest/worker.js";

async function waitForDb(attempts = 30) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await migrate();
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (i === attempts || (code && !["ECONNREFUSED", "57P03", "ENOTFOUND", "EAI_AGAIN"].includes(code))) throw err;
      console.log(`[api] waiting for database (${i}/${attempts})…`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function main() {
  await waitForDb();
  await startWorker();
  const server = createApp().listen(config.port, () => {
    console.log(`[api] listening on :${config.port} (AI provider: ${config.ai.provider})`);
  });
  const shutdown = () => {
    stopWorker();
    server.close(() => closePool().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
