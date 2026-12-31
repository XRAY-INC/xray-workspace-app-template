/**
 * The adapter refuses to boot half configured.
 *
 *   node --test examples/builder-adapter/config.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createAdapterHandler } from "./adapter.mjs";
import { parseAdapterConfig } from "./config.mjs";
import { connectorFromConfig } from "./connectors/connector.mjs";

/** Obviously fake, long enough for the schema, all different. */
const ENV = Object.freeze({
  ADAPTER_EMBED_KEY: "adapter-embed-key-for-tests-not-a-secret",
  ADAPTER_WORKSPACE_ORIGIN: "https://workspace.xray.tech",
  ADAPTER_WORKSPACE_API_KEY: "adapter-service-api-key-for-tests-only",
  ADAPTER_SIGNING_KEY: "adapter-registry-signing-key-for-tests-only",
  ADAPTER_BUILDER: "base44",
  ADAPTER_BUILDER_APP_ORIGIN: "https://builder.example.test",
  ADAPTER_BASE44_API_BASE: "https://api.builder.example.test",
  ADAPTER_BASE44_APP_ID: "app123",
  ADAPTER_BASE44_API_KEY: "base44-api-key-for-tests-only-not-real",
  ADAPTER_BASE44_CREDENTIAL: "personal_access_token",
  ADAPTER_BASE44_WORKSPACE_ID: "ws_tests_only",
});

const issuesFor = (overrides) => {
  const parsed = parseAdapterConfig({ ...ENV, ...overrides });
  assert.equal(parsed.ok, false, `expected a refusal for ${JSON.stringify(overrides)}`);
  return parsed.issues.join("\n");
};

describe("adapter config", () => {
  test("a complete environment parses, with safe defaults", () => {
    const parsed = parseAdapterConfig(ENV);
    assert.equal(parsed.ok, true, parsed.issues?.join("\n"));
    const { config } = parsed;
    assert.equal(config.slug, "builderadapter");
    assert.equal(config.builderOrigin, "https://builder.example.test");
    assert.deepEqual(config.builder.roles, { admin: "admin", member: "user" });
    assert.equal(config.builder.target, "live_site");
    assert.ok(Object.isFrozen(config));
  });

  test("Base44 needs the credential type and workspace id, and the type is never guessed", () => {
    assert.match(issuesFor({ ADAPTER_BASE44_CREDENTIAL: undefined }), /ADAPTER_BASE44_CREDENTIAL: is required/);
    assert.match(issuesFor({ ADAPTER_BASE44_CREDENTIAL: "password" }), /ADAPTER_BASE44_CREDENTIAL/);
    assert.match(issuesFor({ ADAPTER_BASE44_WORKSPACE_ID: undefined }), /ADAPTER_BASE44_WORKSPACE_ID: is required/);
    const { config } = parseAdapterConfig({ ...ENV, ADAPTER_BASE44_CREDENTIAL: "workspace_api_key" });
    assert.equal(config.builder.credential, "workspace_api_key");
  });

  test("an identity provider's sign in page is never the builder origin: it cannot be framed", () => {
    for (const origin of [
      "https://accounts.google.com",
      "https://login.microsoftonline.com",
      "https://LOGIN.LIVE.COM",
      "https://appleid.apple.com",
      "https://eu.login.microsoftonline.com",
    ]) {
      assert.match(issuesFor({ ADAPTER_BUILDER_APP_ORIGIN: origin }), /identity provider/, origin);
    }
    // A look-alike that is not one of them is just an origin.
    assert.equal(parseAdapterConfig({ ...ENV, ADAPTER_BUILDER_APP_ORIGIN: "https://accounts.google.com.example.test" }).ok, true);
  });

  test("upkeep settings: reconcile interval bounded, health member optional and normalized", () => {
    const { config } = parseAdapterConfig({ ...ENV, ADAPTER_HEALTH_MEMBER_EMAIL: "Health.Check@Example.com" });
    assert.equal(config.reconcileMs, 60 * 60_000);
    assert.equal(config.healthMemberEmail, "health.check@example.com");
    assert.equal(parseAdapterConfig(ENV).config.healthMemberEmail, null);
    assert.match(issuesFor({ ADAPTER_RECONCILE_MINUTES: "1" }), /ADAPTER_RECONCILE_MINUTES/);
  });

  test("ADAPTER_COMPANY_ID: optional, and when set it must be a real organization id", () => {
    assert.equal(parseAdapterConfig(ENV).config.companyId, null);
    assert.equal(parseAdapterConfig({ ...ENV, ADAPTER_COMPANY_ID: "org-0000aaaa1111bbbb" }).config.companyId, "org-0000aaaa1111bbbb");
    for (const bad of ["demo", "demo-acme1234", "probe-12345678", "short", "has spaces in it", "x".repeat(65)]) {
      assert.match(issuesFor({ ADAPTER_COMPANY_ID: bad }), /ADAPTER_COMPANY_ID/, bad);
    }
  });

  test("the parsed config boots a real handler with the configured connector", () => {
    const { config } = parseAdapterConfig(ENV);
    const handler = createAdapterHandler({ config, connector: connectorFromConfig(config) });
    assert.equal(typeof handler, "function");
  });

  test("every required key is required", () => {
    for (const name of [
      "ADAPTER_EMBED_KEY",
      "ADAPTER_WORKSPACE_ORIGIN",
      "ADAPTER_WORKSPACE_API_KEY",
      "ADAPTER_SIGNING_KEY",
      "ADAPTER_BUILDER",
      "ADAPTER_BUILDER_APP_ORIGIN",
      "ADAPTER_BASE44_API_BASE",
      "ADAPTER_BASE44_APP_ID",
      "ADAPTER_BASE44_API_KEY",
    ]) {
      assert.match(issuesFor({ [name]: undefined }), new RegExp(name), name);
    }
  });

  test("a reused key is refused, whichever two collide", () => {
    assert.match(issuesFor({ ADAPTER_EMBED_KEY: ENV.ADAPTER_WORKSPACE_API_KEY }), /must differ/);
    assert.match(issuesFor({ ADAPTER_BASE44_API_KEY: ENV.ADAPTER_SIGNING_KEY }), /ADAPTER_BASE44_API_KEY: must differ from ADAPTER_SIGNING_KEY/);
    assert.match(issuesFor({ ADAPTER_EMBED_KEY_PREVIOUS: ENV.ADAPTER_EMBED_KEY }), /must differ/);
  });

  test("origins are https origins only; http only for loopback, opted in", () => {
    assert.match(issuesFor({ ADAPTER_BUILDER_APP_ORIGIN: "http://builder.example.test" }), /must be https/);
    assert.match(issuesFor({ ADAPTER_BUILDER_APP_ORIGIN: "https://builder.example.test/app" }), /origin only/);
    assert.match(issuesFor({ ADAPTER_BASE44_API_BASE: "https://user:pw@api.example.test" }), /origin only/);
    assert.match(issuesFor({ ADAPTER_WORKSPACE_ORIGIN: "http://127.0.0.1:3000" }), /must be https/);
    const loopback = parseAdapterConfig({ ...ENV, ADAPTER_WORKSPACE_ORIGIN: "http://127.0.0.1:3000", ADAPTER_ALLOW_INSECURE_LOOPBACK: "true" });
    assert.equal(loopback.ok, true);
  });

  test("the builder app cannot be the workspace", () => {
    assert.match(issuesFor({ ADAPTER_BUILDER_APP_ORIGIN: ENV.ADAPTER_WORKSPACE_ORIGIN }), /must differ from ADAPTER_WORKSPACE_ORIGIN/);
  });

  test("an unsupported builder, a malformed app id or role, or one role for both is refused", () => {
    assert.match(issuesFor({ ADAPTER_BUILDER: "zite" }), /ADAPTER_BUILDER/);
    assert.match(issuesFor({ ADAPTER_BASE44_APP_ID: "../../admin" }), /ADAPTER_BASE44_APP_ID/);
    assert.match(issuesFor({ ADAPTER_BASE44_ADMIN_ROLE: "Admin Role" }), /ADAPTER_BASE44_ADMIN_ROLE/);
    assert.match(issuesFor({ ADAPTER_BASE44_ADMIN_ROLE: "user" }), /must differ from ADAPTER_BASE44_MEMBER_ROLE/);
  });

  test("an issue names the variable, never the value", () => {
    const issues = issuesFor({ ADAPTER_EMBED_KEY: ENV.ADAPTER_WORKSPACE_API_KEY });
    assert.ok(!issues.includes(ENV.ADAPTER_WORKSPACE_API_KEY));
  });

  test("the entry point refuses to start, out loud, with nothing configured", () => {
    const server = fileURLToPath(new URL("./server.mjs", import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ADAPTER_")));
    let failed = null;
    try {
      execFileSync(process.execPath, [server], { env, stdio: "pipe", timeout: 10_000 });
    } catch (error) {
      failed = error;
    }
    assert.ok(failed, "it started");
    assert.equal(failed.status, 1);
    assert.match(String(failed.stderr), /refusing to start/);
  });

  test(".env.example lists every variable the schema reads, with placeholders only", () => {
    const example = readFileSync(new URL("./.env.example", import.meta.url), "utf8");
    const source = readFileSync(new URL("./config.mjs", import.meta.url), "utf8");
    const declared = [...new Set(source.match(/\bADAPTER_[A-Z0-9_]+(?=:)/g))];
    for (const name of declared) assert.match(example, new RegExp(`${name}=`), name);
    for (const line of example.split("\n").filter((l) => /KEY=/.test(l) && !l.startsWith("#"))) {
      assert.match(line, /replace-me/, `${line.split("=")[0]} must be a placeholder`);
    }
  });
});
