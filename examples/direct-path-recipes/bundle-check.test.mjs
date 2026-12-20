/**
 * The client bundle check (`lovable/scripts/check-client-bundle.mjs`): it must
 * pass a clean built bundle and FAIL the build on a leaking one.
 *
 *   node --test examples/direct-path-recipes/bundle-check.test.mjs
 *
 * Fixtures are small built folders under `fixtures/`, one clean and one per
 * kind of leak. The leaking values are fake.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

import { SECRET_NAMES, scanBundle } from "./lovable/scripts/check-client-bundle.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const SCRIPT = here("./lovable/scripts/check-client-bundle.mjs");
const fixture = (name) => here(`./fixtures/${name}`);

const temp = [];
after(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "bundle-check-"));
  temp.push(dir);
  return dir;
};

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

describe("the bundle check passes a clean bundle", () => {
  test("the clean fixture passes, exit 0", () => {
    assert.deepEqual(scanBundle(fixture("bundle-clean")), { ok: true, scanned: 2, findings: [] });
    const cli = run(fixture("bundle-clean"));
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /passed: 2 file\(s\)/);
  });

  test("the recipe's own browser code is clean: protocol.mjs and workspace-session.mjs, as a bundle would carry them", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "assets"));
    copyFileSync(here("./lovable/src/workspace-kit/protocol.mjs"), join(dir, "assets", "protocol.js"));
    copyFileSync(here("./lovable/src/workspace-session.mjs"), join(dir, "assets", "session.js"));
    const result = scanBundle(dir);
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

describe("the bundle check fails a leaking bundle", () => {
  for (const [name, rule, line] of [
    ["bundle-leaks-name", /server only variable name WORKSPACE_API_KEY/, 3],
    ["bundle-leaks-value", /shaped like a Workspace key \(xre_/, 2],
    ["bundle-leaks-service-key", /server only variable name SUPABASE_SERVICE_ROLE_KEY/, 2],
  ]) {
    test(`${name} fails, exit 1, and never prints the value`, () => {
      const result = scanBundle(fixture(name));
      assert.equal(result.ok, false);
      assert.equal(result.findings.length, 1, JSON.stringify(result.findings));
      assert.match(result.findings[0].rule, rule);
      assert.equal(result.findings[0].line, line);
      const cli = run(fixture(name));
      assert.equal(cli.status, 1);
      assert.match(cli.stderr, /client bundle check FAILED: 1 finding/);
      assert.match(cli.stderr, new RegExp(`assets/index-[0-9a-f]{8}\\.js:${line} `));
      assert.ok(!cli.stderr.includes("00000000FAKE00000000"), "the value was printed");
      assert.ok(!cli.stdout.includes("00000000FAKE00000000"));
    });
  }

  test("every Workspace key prefix is caught: xrs_, xrk_, xre_", () => {
    for (const prefix of ["xrs", "xrk", "xre"]) {
      const dir = tempDir();
      writeFileSync(join(dir, "app.js"), `const k = "${prefix}_FAKE0000FAKE0000";`);
      const result = scanBundle(dir);
      assert.equal(result.ok, false, prefix);
      assert.match(result.findings[0].rule, new RegExp(`${prefix}_`));
    }
  });

  test("a key inside a source map or a minified line is caught, and a word that merely ends in xre_ is not", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "app.js.map"), JSON.stringify({ sourcesContent: ['const k="xrk_FAKE0000FAKE0000"'] }));
    writeFileSync(join(dir, "ok.js"), 'const lexre_FAKE0000FAKE0000 = 1; const xre_ = "short";');
    const result = scanBundle(dir);
    assert.deepEqual(result.findings.map((f) => f.file), ["app.js.map"]);
  });

  test("each server only name is caught, the next embed key once (not also as the current key's name)", () => {
    for (const name of SECRET_NAMES) {
      const dir = tempDir();
      writeFileSync(join(dir, "app.js"), `const v = import.meta.env.VITE_${name};`);
      const result = scanBundle(dir);
      assert.equal(result.findings.length, 1, `${name}: ${JSON.stringify(result.findings)}`);
      assert.ok(result.findings[0].rule.endsWith(name));
    }
  });

  test("--name adds the app's own secret names", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "app.js"), "const v = import.meta.env.VITE_PAYMENTS_SECRET;");
    assert.equal(run(dir).status, 0);
    const cli = run(dir, "--name", "PAYMENTS_SECRET");
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /PAYMENTS_SECRET/);
  });
});

describe("a check that checked nothing has not passed", () => {
  test("a missing folder, a file instead of a folder, or an empty folder exits 2", () => {
    assert.equal(run(join(tempDir(), "dist")).status, 2);
    assert.equal(run(here("./lovable/scripts/check-client-bundle.mjs")).status, 2);
    assert.equal(run(tempDir()).status, 2);
    assert.equal(run().status, 2);
    assert.equal(run(fixture("bundle-clean"), "--name", "lowercase").status, 2);
  });

  test("the script is wired the way the guide says", () => {
    const guide = readFileSync(here("./lovable/README.md"), "utf8");
    assert.match(guide, /"build": "vite build && node scripts\/check-client-bundle\.mjs dist"/);
  });
});
