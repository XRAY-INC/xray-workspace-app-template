// The Order tracker's server: the XRAY Workspace contract routes and the
// page's own API, in one Supabase edge function named `workspace`.
//
// Workspace sign in lives in ../_shared/workspace-kit/. Do not edit those files.
//
// Secrets (Supabase dashboard, Edge Functions, Secrets; never in the page):
//   WORKSPACE_SLUG            your registered app id
//   WORKSPACE_ORIGIN          exactly https://workspace.xray.tech
//   WORKSPACE_API_KEY         xrk_... from the Developer Portal
//   WORKSPACE_EMBED_KEY       xre_... from the Developer Portal
//   WORKSPACE_EMBED_KEY_NEXT  only while the embed key rotates
//   APP_VERSION               optional, served at /api/v1/version
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to every edge
// function; this file reads them and nothing else.

// First, before anything from workspace-kit/: the kit expects a global Buffer.
import "../_shared/node-globals.mjs";

import { createPostgrestOrderStore } from "../_shared/order-store.mjs";
import { createWorkspaceHandler, readWorkspaceConfig } from "../_shared/workspace-routes.mjs";

const env = (name: string): string | undefined => Deno.env.get(name);

// Throws at start up, naming the missing setting (never its value).
const config = readWorkspaceConfig(env, {
  displayName: "Order tracker",
  tagline: "Orders, status and delivery dates",
  description: "Tracks each member's orders inside XRAY Workspace.",
  embedPath: "/",
});

const supabaseUrl = env("SUPABASE_URL");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
if (!supabaseUrl || !serviceKey) {
  throw new Error("Order tracker: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
}

const handler = createWorkspaceHandler({
  config,
  store: createPostgrestOrderStore({ supabaseUrl, serviceKey }),
  // A type and a reason only: never a token, an email or a key.
  onEvent: (event: { type: string; reason?: string }) => console.log(JSON.stringify({ app: "order-tracker", ...event })),
});

Deno.serve(handler);
