#!/usr/bin/env node
/* eslint-disable no-console -- a runnable fixture: stdout is its interface. */
/**
 * Boots the records front end from the environment (config.mjs).
 *
 *   node --env-file=examples/records-front-end/.env examples/records-front-end/server.mjs
 *
 * Refuses to start on a missing, malformed or reused key, naming the variable
 * and never the value. Audit events go to stdout as JSON lines; none of them
 * carries a token, an API key, a vendor token or an email.
 */
import http from "node:http";

import { createRecordsHandler } from "./app.mjs";
import { parseRecordsConfig } from "./config.mjs";
import { transportFromConfig } from "./transport.mjs";

const parsed = parseRecordsConfig(process.env);
if (!parsed.ok) {
  console.error("records-front-end: refusing to start.");
  for (const issue of parsed.issues) console.error(`  · ${issue}`);
  console.error("See examples/records-front-end/.env.example.");
  process.exit(1);
}
const config = parsed.config;

const handler = createRecordsHandler({
  config,
  transport: transportFromConfig(config),
  onEvent: (event) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event })),
});

// Deletions and acks that are due. `unref` so the timer never keeps a stopping process alive.
setInterval(() => {
  handler.offboarding.runDue().catch(() => console.error(JSON.stringify({ type: "offboard_sweep_failed" })));
}, 60_000).unref();

http.createServer(handler).listen(config.port, () => {
  console.log(`records-front-end listening on http://127.0.0.1:${config.port}`);
  console.log(`  slug              ${config.slug}`);
  console.log(`  workspace origin  ${config.workspaceOrigin}  (frame-ancestors of /embed)`);
  console.log(`  vendor            ${config.vendor.name} at ${config.vendor.apiBase}`);
  console.log(`  columns           org=${config.fields.org} owner=${config.fields.owner} title=${config.fields.title}`);
});
