/**
 * Start the Order tracker on Replit. Reads Replit Secrets and the database
 * URL, prepares the table, and listens. Refuses to start on a missing or
 * wrong setting, naming it but never printing its value.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import pg from "pg";

import { createPgOrderStore } from "./pg-store.mjs";
import { createOrderTrackerServer } from "./server.mjs";
import { readWorkspaceConfig } from "./workspace-routes.mjs";

const config = readWorkspaceConfig((name) => process.env[name], {
  displayName: "Order tracker",
  tagline: "Orders, status and delivery dates",
  description: "Tracks each member's orders inside XRAY Workspace.",
  embedPath: "/",
});

if (!process.env.DATABASE_URL) throw new Error("Order tracker: DATABASE_URL is required (add a PostgreSQL database in Replit)");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
// The database closes idle connections (Replit's does when it sleeps). The pool
// replaces them, but with no listener here Node would stop the server.
pool.on("error", () => console.log(JSON.stringify({ app: "order-tracker", type: "database_connection_lost" })));
await pool.query(await readFile(new URL("./schema.sql", import.meta.url), "utf8"));

const server = createOrderTrackerServer({
  config,
  store: createPgOrderStore(pool),
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  // A type and a reason only: never a token, an email or a key.
  onEvent: (event) => console.log(JSON.stringify({ app: "order-tracker", ...event })),
});

const port = Number(process.env.PORT ?? 3000);
server.listen(port, "0.0.0.0", () => console.log(`Order tracker listening on ${port}`));
