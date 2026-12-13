import { loadConfig } from "./config.js";
import { buildApp } from "./app.js";

async function main() {
  const config = loadConfig();
  const { app, operations } = await buildApp(config);
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch {
    await app.close();
    throw new Error("Cannot listen on configured host/port.");
  }
  console.info(
    JSON.stringify({
      event: "started",
      service: "procurement",
      mode: config.mode,
      port: config.port,
      unresolvedOperations: operations.listUnresolved().length,
      ledgerConnected: false,
    }),
  );
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void app.close().catch(() => {
        process.exitCode = 1;
      });
    });
  }
}

main().catch(() => {
  console.error(
    JSON.stringify({
      event: "startup_failed",
      message:
        "Check configuration, database access and port. No configuration values were logged.",
    }),
  );
  process.exitCode = 1;
});
