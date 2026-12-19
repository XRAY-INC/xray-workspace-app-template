#!/usr/bin/env node
/* eslint-disable no-console -- a runnable fixture: stdout is its interface. */
/**
 * Boots the Builder Adapter from the environment (config.mjs).
 *
 *   npm run start:adapter      # reads examples/builder-adapter/.env
 *
 * Refuses to start on a missing, malformed or reused key, naming the variable
 * and never the value. Audit events go to stdout as JSON lines; none of them
 * carries a token, a sign in link, an API key or an email.
 */
import http from "node:http";

import { createAdapterHandler } from "./adapter.mjs";
import { parseAdapterConfig } from "./config.mjs";
import { connectorFromConfig } from "./connectors/connector.mjs";

const parsed = parseAdapterConfig(process.env);
if (!parsed.ok) {
  console.error("builder-adapter: refusing to start.");
  for (const issue of parsed.issues) console.error(`  · ${issue}`);
  console.error("See examples/builder-adapter/.env.example.");
  process.exit(1);
}
const config = parsed.config;

const handler = createAdapterHandler({
  config,
  connector: connectorFromConfig(config),
  onEvent: (event) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event })),
});

// Deletions and acks that are due. `unref` so the timer never keeps a stopping process alive.
setInterval(() => {
  handler.offboarding.runDue().catch(() => console.error(JSON.stringify({ type: "offboard_sweep_failed" })));
}, 60_000).unref();

// The provisioning ledger, reconciled on a schedule. The report names accounts
// to remove or change in the builder, so only its counts are logged (the
// "reconciled" event); a real service sends the report to its operators
// (docs/decisions/0001-builder-adapter-deployment.md).
setInterval(() => {
  handler.reconcile().catch(() => console.error(JSON.stringify({ type: "reconcile_failed" })));
}, config.reconcileMs).unref();

http.createServer(handler).listen(config.port, () => {
  console.log(`builder-adapter listening on http://127.0.0.1:${config.port}`);
  console.log(`  slug              ${config.slug}`);
  console.log(`  workspace origin  ${config.workspaceOrigin}  (frame-ancestors of /embed)`);
  console.log(`  builder           ${config.builder.name} at ${config.builderOrigin}  (frame-src of /embed)`);
});
