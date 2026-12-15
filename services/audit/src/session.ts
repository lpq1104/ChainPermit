import { AuditError } from "./contract.ts";
import { AuditReader } from "./reader.ts";

export function openSession(env: NodeJS.ProcessEnv) {
  const mode = env.SERVICE_MODE ?? "mock";
  if (mode !== "mock" && mode !== "real") throw new Error("SERVICE_MODE 配置错误");
  const scenario = env.MOCK_SCENARIO ?? "normal";
  if (mode === "mock" && !["normal", "missing-approval", "unavailable"].includes(scenario)) {
    throw new Error("MOCK_SCENARIO 配置错误");
  }

  async function open() {
    if (mode === "mock") {
      if (scenario === "unavailable") throw new AuditError("DEPENDENCY_UNAVAILABLE");
      const { mockPeer } = await import("./mock.ts");
      return new AuditReader(mockPeer(scenario === "missing-approval"));
    }
    const { readProfile } = await import("./profile.ts");
    const config = readProfile(env);
    const { connectOrgA } = await import("./orga.ts");
    return new AuditReader(connectOrgA(config));
  }

  let current: Promise<AuditReader> | undefined;
  function reader() {
    return current ??= open().catch(error => {
      current = undefined;
      if (error instanceof AuditError) throw error;
      throw new AuditError("DEPENDENCY_UNAVAILABLE", "READER_START_FAILED");
    });
  }

  async function health() {
    let status = "UP";
    try {
      const audit = await reader();
      await audit.probe();
    } catch (error) {
      status = error instanceof AuditError && ["PROFILE_INVALID", "CREDENTIALS_MISSING"].includes(error.diagnostic)
        ? "NOT_CONFIGURED" : "DOWN";
    }
    return {
      up: status === "UP",
      data: {
        service: "audit", mode,
        dependencies: mode === "mock" ? { fabric: { status: "NOT_CONFIGURED" }, mockLedger: { status } }
          : { fabric: { status } },
      },
    };
  }

  async function close() {
    const audit = await current?.catch(() => undefined);
    audit?.close();
  }
  return { mode, reader, health, close };
}
