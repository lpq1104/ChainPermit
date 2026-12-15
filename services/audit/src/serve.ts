import { createAuditServer } from "./server.ts";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT ?? 3103);
const service = createAuditServer(process.env);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => service.close());
}
service.listen(port, host, () => {
  console.log("ChainPermit audit", process.env.SERVICE_MODE ?? "mock", `http://${host}:${port}`);
});
