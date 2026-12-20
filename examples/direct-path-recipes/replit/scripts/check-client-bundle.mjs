#!/usr/bin/env node
/**
 * Fail the build when the built client bundle could leak a server secret.
 *
 *   node scripts/check-client-bundle.mjs dist
 *   node scripts/check-client-bundle.mjs dist --name MY_OTHER_SECRET
 *
 * Wire it after the build, so a leaking bundle never deploys:
 *
 *   "build": "vite build && node scripts/check-client-bundle.mjs dist"
 *
 * It reads every file under the folder and fails (exit 1) on:
 *
 *   · the NAME of a server only variable: the Workspace embed and API keys,
 *     the next embed key, and the database's server side key. A name in the
 *     bundle means code that runs in the browser reaches for the secret,
 *     including through a `VITE_` prefix;
 *   · any VALUE shaped like an XRAY Workspace key: `xrs_`, `xrk_` or `xre_`
 *     followed by key characters.
 *
 * It never prints a value it found, only the file, the rule and a line number.
 * A missing or empty folder is a failure too (exit 2): a check that found
 * nothing to check has not passed.
 *
 * Node 20 or later, `node:*` only.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Server only variable names. Never in code the browser runs. */
export const SECRET_NAMES = Object.freeze([
  "WORKSPACE_EMBED_KEY",
  "WORKSPACE_EMBED_KEY_NEXT",
  "WORKSPACE_API_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
]);

/** XRAY Workspace key prefixes: signing (xrs_), API (xrk_), embed (xre_). */
export const KEY_VALUE = /(?<![A-Za-z0-9])(xrs|xrk|xre)_[A-Za-z0-9_-]{8,}/g;

/** Every file under `dir`, recursively. Symlinks are not followed. */
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/**
 * @param {string} dir
 * @param {{names?: string[]}} [options]
 * @returns {{ok: boolean, scanned: number, findings: {file: string, line: number, rule: string}[], error?: string}}
 */
export function scanBundle(dir, options = {}) {
  const names = [...SECRET_NAMES, ...(options.names ?? [])];
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return { ok: false, scanned: 0, findings: [], error: `no such folder: ${dir}` };
  }
  if (!stat.isDirectory()) return { ok: false, scanned: 0, findings: [], error: `not a folder: ${dir}` };

  const findings = [];
  let scanned = 0;
  for (const file of walk(dir)) {
    scanned += 1;
    // latin1 keeps every byte, so a key inside a binary or a source map is still seen.
    const text = readFileSync(file).toString("latin1");
    const shown = relative(dir, file);
    for (const name of names) {
      let index = text.indexOf(name);
      while (index !== -1) {
        // The next embed key's name contains the embed key's name; report each name once per place.
        const longer = names.some((other) => other !== name && other.includes(name) && text.startsWith(other, index - other.indexOf(name)));
        if (!longer) findings.push({ file: shown, line: lineOf(text, index), rule: `server only variable name ${name}` });
        index = text.indexOf(name, index + name.length);
      }
    }
    for (const match of text.matchAll(KEY_VALUE)) {
      findings.push({ file: shown, line: lineOf(text, match.index), rule: `a value shaped like a Workspace key (${match[1]}_...)` });
    }
  }
  if (scanned === 0) return { ok: false, scanned, findings, error: `nothing to check in ${dir}` };
  return { ok: findings.length === 0, scanned, findings };
}

function main(argv) {
  const args = argv.slice(2);
  const names = [];
  let dir;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--name") names.push(args[++i]);
    else if (dir === undefined) dir = args[i];
    else {
      console.error(`unexpected argument: ${args[i]}`);
      return 2;
    }
  }
  if (!dir || names.some((name) => !/^[A-Z][A-Z0-9_]{2,}$/.test(name ?? ""))) {
    console.error("usage: node check-client-bundle.mjs <built folder> [--name SECRET_NAME ...]");
    return 2;
  }
  const result = scanBundle(resolve(dir), { names });
  if (result.error) {
    console.error(`client bundle check: ${result.error}`);
    return 2;
  }
  if (!result.ok) {
    console.error(`client bundle check FAILED: ${result.findings.length} finding(s) in ${dir}`);
    for (const finding of result.findings) console.error(`  ${finding.file}:${finding.line}  ${finding.rule}`);
    console.error("A server secret, or code that reaches for one, is in the browser bundle. Move it to the server.");
    return 1;
  }
  console.log(`client bundle check passed: ${result.scanned} file(s) in ${dir}, no server secret names or Workspace key values`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv);
}
