import { loadConfig } from "./config.js";
import { loadOrgP, OrgPConfigurationError } from "./orgp.js";

try {
  const config = loadConfig();
  if (config.mode !== "real" || !config.orgpConnectionProfile)
    throw new OrgPConfigurationError("REAL_ORGP_PROFILE_REQUIRED");
  const identities = loadOrgP(config.orgpConnectionProfile, config.sessions);
  console.info(
    JSON.stringify({
      result: "ORGP_SIGNERS_OK",
      ...identities.connection,
      networkConnection: "NOT_CHECKED",
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      result: "ORGP_CHECK_FAILED",
      reason:
        error instanceof OrgPConfigurationError
          ? error.diagnostic
          : "ORGP_CONFIGURATION_INVALID",
    }),
  );
  process.exitCode = 1;
}
