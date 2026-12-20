/**
 * The Order tracker's records, in the Lovable project's own Supabase database,
 * read and written from the edge function only.
 *
 * It talks to the project's REST API (PostgREST) with `fetch`, so the function
 * needs no client library. The key it uses is the project's server side key
 * (`SUPABASE_SERVICE_ROLE_KEY`, which Supabase provides to edge functions). It
 * bypasses row level security, so it must never reach the browser; the
 * table has RLS on and no policies (see the migration), so the browser's
 * public key cannot read it at all. Tenancy is enforced HERE: every query
 * carries both `company_id` and `member_email` from the verified token.
 *
 * Filters travel as query parameters to the project's own database API, from
 * the server. That is how PostgREST works; it is never the browser, and never
 * a token.
 *
 * Swap this file for your own tables. Keep the five methods and the rule that
 * every one of them filters by both owner fields.
 */

const COLUMNS = "id,title,status,created_at,updated_at";
const TABLE = /^[a-z_][a-z0-9_]{0,62}$/;

const toRecord = (row) => ({
  id: String(row.id),
  title: String(row.title),
  status: String(row.status),
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
});

/**
 * @param {{
 *   supabaseUrl: string,          // https://<project-ref>.supabase.co
 *   serviceKey: string,           // server only
 *   table?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export function createPostgrestOrderStore(options) {
  const { supabaseUrl, serviceKey, table = "workspace_orders", timeoutMs = 3_000, fetchImpl = fetch } = options ?? {};
  let base;
  try {
    base = new URL(supabaseUrl);
  } catch {
    throw new Error("order store: supabaseUrl must be a URL");
  }
  // Loopback http is for local development only; anything else must be https.
  const loopback = base.hostname === "127.0.0.1" || base.hostname === "localhost";
  if (base.protocol !== "https:" && !(loopback && base.protocol === "http:")) throw new Error("order store: supabaseUrl must be https");
  if (typeof serviceKey !== "string" || serviceKey.length < 20) throw new Error("order store: serviceKey is required");
  if (!TABLE.test(table)) throw new Error("order store: table must be a plain table name");

  const endpoint = new URL(`/rest/v1/${table}`, base.origin);
  // A legacy service_role key is a JWT and also goes in Authorization; a new
  // `sb_secret_` key goes in `apikey` only.
  const authHeaders = serviceKey.startsWith("eyJ") ? { apikey: serviceKey, authorization: `Bearer ${serviceKey}` } : { apikey: serviceKey };

  async function call(params, init = {}) {
    const url = new URL(endpoint);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response;
    try {
      response = await fetchImpl(url.toString(), {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json", ...authHeaders, ...(init.headers ?? {}) },
      });
    } catch {
      throw new Error("order store: database unreachable");
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`order store: database answered ${response.status}`);
    if (response.status === 204) return null;
    const text = await response.text();
    if (text.length === 0) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("order store: database answered something that is not JSON");
    }
  }

  const ownerFilter = (owner) => ({ company_id: `eq.${owner.companyId}`, member_email: `eq.${owner.email}` });

  return Object.freeze({
    async ready() {
      await call({ select: "id", limit: "1" });
      return true;
    },
    async list(owner) {
      const rows = await call({ select: COLUMNS, ...ownerFilter(owner), archived: "is.false", order: "created_at.desc", limit: "100" });
      return Array.isArray(rows) ? rows.map(toRecord) : [];
    },
    async get(owner, id) {
      const rows = await call({ select: COLUMNS, ...ownerFilter(owner), id: `eq.${id}`, archived: "is.false", limit: "1" });
      return Array.isArray(rows) && rows.length === 1 ? toRecord(rows[0]) : null;
    },
    async ensureStarter(owner, record) {
      // Idempotent: the starter's id is fixed per member, and a second insert
      // is ignored. Archive it (archived = true) rather than delete it, or it
      // comes back on the member's next visit.
      await call(
        { on_conflict: "id" },
        {
          method: "POST",
          headers: { "content-type": "application/json", prefer: "resolution=ignore-duplicates,return=minimal" },
          body: JSON.stringify({ id: record.id, company_id: owner.companyId, member_email: owner.email, title: record.title, status: record.status }),
        },
      );
    },
    async create(owner, record) {
      const rows = await call(
        { select: COLUMNS },
        {
          method: "POST",
          headers: { "content-type": "application/json", prefer: "return=representation" },
          body: JSON.stringify({ id: record.id, company_id: owner.companyId, member_email: owner.email, title: record.title, status: record.status }),
        },
      );
      if (!Array.isArray(rows) || rows.length !== 1) throw new Error("order store: insert returned no row");
      return toRecord(rows[0]);
    },
  });
}
