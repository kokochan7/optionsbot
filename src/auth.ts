import type { Env } from "./types";

export interface AuthCheckResult {
  authorized: boolean;
  cfAccessEnabled: boolean;
  cfAccessEmail: string | null;
  tokenAuthEnabled: boolean;
  reason?: string;
}

/**
 * Checks Cloudflare Access Zero Trust headers and/or optional DASHBOARD_ADMIN_TOKEN.
 * - When Cloudflare Access protects optionsbot.kennykao.workers.dev, Cloudflare injects
 *   `Cf-Access-Authenticated-User-Email` and `Cf-Access-Jwt-Assertion` after edge auth.
 * - If REQUIRE_AUTH="true" or DASHBOARD_ADMIN_TOKEN is set, mutating/API requests require
 *   either a Cloudflare Access identity OR `Authorization: Bearer <DASHBOARD_ADMIN_TOKEN>`.
 */
export function checkRequestAuth(request: Request, env: Env): AuthCheckResult {
  const cfEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
  const cfJwt = request.headers.get("Cf-Access-Jwt-Assertion");
  const cfAccessEnabled = Boolean(cfEmail && cfJwt);

  const expectedToken = (env.DASHBOARD_ADMIN_TOKEN ?? "").trim();
  const tokenAuthEnabled = expectedToken.length > 0;
  const requireAuth = env.REQUIRE_AUTH === "true" || tokenAuthEnabled;

  if (!requireAuth) {
    return {
      authorized: true,
      cfAccessEnabled,
      cfAccessEmail: cfEmail,
      tokenAuthEnabled: false,
    };
  }

  if (cfAccessEnabled) {
    return {
      authorized: true,
      cfAccessEnabled: true,
      cfAccessEmail: cfEmail,
      tokenAuthEnabled,
    };
  }

  const authHeader = request.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (tokenAuthEnabled && token.length > 0 && timingSafeEqual(token, expectedToken)) {
    return {
      authorized: true,
      cfAccessEnabled: false,
      cfAccessEmail: null,
      tokenAuthEnabled: true,
    };
  }

  return {
    authorized: false,
    cfAccessEnabled,
    cfAccessEmail: cfEmail,
    tokenAuthEnabled,
    reason: "Unauthorized: enable Cloudflare Access or provide Bearer DASHBOARD_ADMIN_TOKEN.",
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
