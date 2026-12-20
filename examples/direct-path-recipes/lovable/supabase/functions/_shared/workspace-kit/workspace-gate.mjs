/**
 * The server gate for an app on the direct path (../DIRECT-PATH.md): one
 * function every API route of a code builder app (Lovable, Replit, Bolt, v0)
 * calls before it touches data.
 *
 *   import { createWorkspaceGate } from "./workspace-kit/workspace-gate.mjs";
 *   const gate = createWorkspaceGate({ slug, embedKeys, workspaceOrigin, workspaceApiKey });
 *   const checked = await gate(req, { write: true });
 *   if (checked.status) return res.status(checked.status).json({ error: { code: checked.code } });
 *   // checked.access.email and checked.access.companyId are the ONLY identity you use.
 *
 * It adds no rule of its own. The rules live in identity-token.mjs and
 * authorize.mjs, which are byte for byte the reference's
 * (embedded-team-app); a test in this repository fails if they drift. This
 * file only puts them in the order the reference uses and answers the same
 * codes:
 *
 *   no token, bad signature, wrong audience        401 UNAUTHENTICATED
 *   an expired token                               401 TOKEN_EXPIRED (re-announce `ready`)
 *   an org-export token, anywhere                  403 SCOPE_INSUFFICIENT
 *   a demo or placeholder organization             403 TENANT_NOT_ELIGIBLE
 *   a read only token trying to write              403 SCOPE_INSUFFICIENT
 *   the Workspace says this member may not         403 NOT_AUTHORIZED
 *   the Workspace cannot be asked                  503 AUTHORIZATION_UNAVAILABLE (never an allow)
 *
 * No module level side effects and no environment reads: the caller passes
 * the configuration in, so the gate works in any server (Express, Hono, a
 * Replit server, an edge function that can import node:crypto and zod).
 */
import { authorizeRequest } from "./authorize.mjs";
import { isRealTenant, verifyIdentityToken } from "./identity-token.mjs";

const SLUG = /^[a-z0-9]{3,32}$/;

/**
 * @param {{
 *   slug: string,                 // your registered app id: the token's audience
 *   embedKeys: string[],          // the embed key (and the previous one during a rotation)
 *   workspaceOrigin: string,      // exactly "https://workspace.xray.tech"
 *   workspaceApiKey: string,      // server only; authenticates the authorize call
 *   authorizeTimeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   clock?: () => number,         // milliseconds
 * }} options
 */
export function createWorkspaceGate(options) {
  const { slug, embedKeys, workspaceOrigin, workspaceApiKey, authorizeTimeoutMs = 2_000, fetchImpl, clock = Date.now } = options ?? {};
  // Refuse to build a gate that could not check anything: fail at start up, not per request.
  if (typeof slug !== "string" || !SLUG.test(slug)) throw new Error("workspace gate: slug must be your registered app id");
  if (!Array.isArray(embedKeys) || embedKeys.length === 0 || embedKeys.some((k) => typeof k !== "string" || k.length < 24)) {
    throw new Error("workspace gate: embedKeys must hold the embed key");
  }
  if (typeof workspaceApiKey !== "string" || workspaceApiKey.length < 24) throw new Error("workspace gate: workspaceApiKey is required");
  if (embedKeys.includes(workspaceApiKey)) throw new Error("workspace gate: the embed key and the API key must differ");
  let origin;
  try {
    origin = new URL(workspaceOrigin);
  } catch {
    throw new Error("workspace gate: workspaceOrigin must be an origin");
  }
  if (origin.protocol !== "https:" || origin.origin !== workspaceOrigin) {
    throw new Error("workspace gate: workspaceOrigin must be exactly an https origin");
  }
  const config = Object.freeze({ slug, embedKeys: Object.freeze([...embedKeys]), workspaceOrigin, workspaceApiKey, authorizeTimeoutMs });

  /**
   * @param {{headers: Record<string, string | string[] | undefined>}} req
   * @param {{write?: boolean}} [intent]  `write`: anything that changes data, or reads someone else's
   * @returns {Promise<{access: object} | {status: number, code: string}>}
   */
  return async function gate(req, { write = false } = {}) {
    const header = req?.headers?.authorization;
    const match = /^Bearer (\S+)$/.exec(typeof header === "string" ? header : "");
    if (!match) return { status: 401, code: "UNAUTHENTICATED" };
    const verified = verifyIdentityToken(match[1], {
      secrets: config.embedKeys,
      audience: config.slug,
      now: Math.floor(clock() / 1000),
    });
    if (!verified.ok) return { status: 401, code: verified.reason === "expired" ? "TOKEN_EXPIRED" : "UNAUTHENTICATED" };
    const { identity } = verified;
    // An org-export token is for the organization export and nothing else; never a way in.
    if (identity.scope.includes("org-export")) return { status: 403, code: "SCOPE_INSUFFICIENT" };
    // A demo or placeholder organization is never a tenant: store and read nothing under it.
    if (!isRealTenant(identity.companyId)) return { status: 403, code: "TENANT_NOT_ELIGIBLE" };

    if (!write) return { access: Object.freeze({ email: identity.email, companyId: identity.companyId, isAdmin: false }) };

    if (!identity.scope.some((s) => s === "write" || s === "embed")) return { status: 403, code: "SCOPE_INSUFFICIENT" };
    const now = await authorizeRequest({ token: match[1], identity, config, fetchImpl, clock });
    if (!now.ok) {
      if (now.reason === "expired") return { status: 401, code: "TOKEN_EXPIRED" };
      if (now.reason === "forbidden") return { status: 403, code: "NOT_AUTHORIZED" };
      return { status: 503, code: "AUTHORIZATION_UNAVAILABLE" };
    }
    return { access: now.access }; // now.access.isAdmin is the CURRENT role
  };
}
