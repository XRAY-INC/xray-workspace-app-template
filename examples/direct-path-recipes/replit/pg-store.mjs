/**
 * The Order tracker's records in Replit's PostgreSQL database.
 *
 * Takes a `pg` Pool (or anything with `query(text, params)`), so this file
 * imports nothing. Every query is parameterized, and every one filters by
 * BOTH `company_id` and `member_email` from the verified Workspace token.
 *
 * Swap this file for your own tables. Keep the five methods and the rule that
 * every one of them filters by both owner fields.
 */
const TABLE = /^[a-z_][a-z0-9_]{0,62}$/;

const toRecord = (row) => ({
  id: String(row.id),
  title: String(row.title),
  status: String(row.status),
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
});

/** @param {{query: (text: string, params?: unknown[]) => Promise<{rows: object[]}>}} pool */
export function createPgOrderStore(pool, { table = "workspace_orders" } = {}) {
  if (typeof pool?.query !== "function") throw new Error("order store: needs a pg Pool");
  if (!TABLE.test(table)) throw new Error("order store: table must be a plain table name");
  const columns = "id, title, status, created_at, updated_at";

  return Object.freeze({
    async ready() {
      await pool.query("select 1");
      return true;
    },
    async list(owner) {
      const { rows } = await pool.query(
        `select ${columns} from ${table} where company_id = $1 and member_email = $2 and archived = false order by created_at desc limit 100`,
        [owner.companyId, owner.email],
      );
      return rows.map(toRecord);
    },
    async get(owner, id) {
      const { rows } = await pool.query(
        `select ${columns} from ${table} where company_id = $1 and member_email = $2 and id = $3 and archived = false limit 1`,
        [owner.companyId, owner.email, id],
      );
      return rows.length === 1 ? toRecord(rows[0]) : null;
    },
    async ensureStarter(owner, record) {
      // Idempotent: the starter's id is fixed per member. Archive it rather
      // than delete it, or it comes back on the member's next visit.
      await pool.query(
        `insert into ${table} (id, company_id, member_email, title, status) values ($1, $2, $3, $4, $5) on conflict (id) do nothing`,
        [record.id, owner.companyId, owner.email, record.title, record.status],
      );
    },
    async create(owner, record) {
      const { rows } = await pool.query(
        `insert into ${table} (id, company_id, member_email, title, status) values ($1, $2, $3, $4, $5) returning ${columns}`,
        [record.id, owner.companyId, owner.email, record.title, record.status],
      );
      if (rows.length !== 1) throw new Error("order store: insert returned no row");
      return toRecord(rows[0]);
    },
  });
}
