import { createHash, timingSafeEqual } from "node:crypto";
import type { Principal, Role, Session } from "./config.js";
import { AppError } from "./errors.js";

const digest = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

export function createAuthenticator(sessions: readonly Session[]) {
  const entries = sessions.map(({ token, ...principal }) => ({
    tokenDigest: digest(token),
    principal,
  }));
  return (authorization: string | undefined): Principal => {
    const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(authorization ?? "");
    if (!match?.[1])
      throw new AppError("UNAUTHENTICATED", "Missing or invalid session.");
    const candidate = digest(match[1]);
    let principal: Principal | undefined;
    for (const entry of entries) {
      if (timingSafeEqual(candidate, entry.tokenDigest))
        principal = entry.principal;
    }
    if (!principal)
      throw new AppError("UNAUTHENTICATED", "Missing or invalid session.");
    return principal;
  };
}

export function requireRole(
  principal: Principal,
  roles: readonly Role[],
): void {
  if (!roles.includes(principal.role)) {
    throw new AppError(
      "FORBIDDEN",
      "This session cannot perform this operation.",
    );
  }
}
