/**
 * The recipes carry copies, so each recipe folder is a drop in layout for its
 * builder. A copy that drifts is a fork, so this test holds every copy byte
 * for byte to its source:
 *
 *   · the kit files: to examples/builder-adapter/direct-path-kit/, which a
 *     test there holds to the reference (embedded-team-app);
 *   · the recipe's own shared files: the Replit copies to the Lovable ones.
 *
 * It also holds the recipes to the repository's rules: their deployable code
 * imports only `zod`, `node:*` and its own files (plus `pg` in the Replit
 * entry point, a dependency of that recipe only), and nothing in the folder
 * uses a name this repository does not.
 *
 *   node --test examples/direct-path-recipes/recipes-kit.test.mjs
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

const root = fileURLToPath(new URL("./", import.meta.url));
const read = (path) => readFileSync(new URL(path, import.meta.url));

const KIT = "../builder-adapter/direct-path-kit/";
const COPIES = [
  [`${KIT}identity-token.mjs`, "./lovable/supabase/functions/_shared/workspace-kit/identity-token.mjs"],
  [`${KIT}authorize.mjs`, "./lovable/supabase/functions/_shared/workspace-kit/authorize.mjs"],
  [`${KIT}workspace-gate.mjs`, "./lovable/supabase/functions/_shared/workspace-kit/workspace-gate.mjs"],
  [`${KIT}protocol.mjs`, "./lovable/src/workspace-kit/protocol.mjs"],
  [`${KIT}identity-token.mjs`, "./replit/workspace-kit/identity-token.mjs"],
  [`${KIT}authorize.mjs`, "./replit/workspace-kit/authorize.mjs"],
  [`${KIT}workspace-gate.mjs`, "./replit/workspace-kit/workspace-gate.mjs"],
  [`${KIT}protocol.mjs`, "./replit/public/workspace-kit/protocol.mjs"],
  ["./lovable/supabase/functions/_shared/workspace-routes.mjs", "./replit/workspace-routes.mjs"],
  ["./lovable/src/workspace-session.mjs", "./replit/public/workspace-session.mjs"],
  ["./lovable/scripts/check-client-bundle.mjs", "./replit/scripts/check-client-bundle.mjs"],
];

describe("every copy is its source, byte for byte", () => {
  for (const [source, copy] of COPIES) {
    test(`${copy} is ${source}`, () => {
      assert.ok(read(copy).equals(read(source)), `${copy} drifted: copy ${source} over it`);
    });
  }
});

/** Every file under a folder, as paths relative to this folder. */
function files(dir) {
  const out = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path));
    else out.push(path);
  }
  return out;
}

const importsOf = (source) =>
  [...source.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+"([^"]+)";/gms), ...source.matchAll(/^\s*import\s+"([^"]+)";/gm)].map((m) => m[1]);

describe("deployable code imports only what the repository allows", () => {
  const deployable = [...files("lovable/supabase"), ...files("lovable/src"), ...files("lovable/scripts"), ...files("replit")].filter((f) =>
    /\.(mjs|ts|js)$/.test(f),
  );

  test("the recipes' code imports zod, node:* and its own files only (pg in the Replit entry point)", () => {
    assert.ok(deployable.length >= 15, `found only ${deployable.length} files`);
    for (const file of deployable) {
      for (const from of importsOf(readFileSync(join(root, file), "utf8"))) {
        const allowed =
          from.startsWith("./") ||
          from.startsWith("../") ||
          from.startsWith("node:") ||
          from === "zod" ||
          (file === join("replit", "main.mjs") && from === "pg");
        assert.ok(allowed, `${file} imports ${from}`);
        if (from.startsWith("../")) {
          // Up only inside the recipe's own folder (the edge function reaching _shared).
          const target = relative(root, join(root, file, "..", from));
          assert.ok(target.startsWith(file.split("/")[0]), `${file} reaches outside its recipe: ${from}`);
        }
      }
    }
  });

  test("the Replit recipe's dependencies live in its own package.json, not the repository's", () => {
    const recipe = JSON.parse(read("./replit/package.json"));
    assert.deepEqual(Object.keys(recipe.dependencies).sort(), ["pg", "zod"]);
    const repo = JSON.parse(read("../../package.json"));
    assert.deepEqual(Object.keys(repo.dependencies), ["zod"]);
  });
});

describe("wording", () => {
  const text = files(".")
    // This file names the words it looks for.
    .filter((f) => f !== "recipes-kit.test.mjs")
    .filter((f) => /\.(mjs|ts|js|md|json|toml|sql|html)$|_headers$|_redirects$|\.replit$/.test(f))
    .map((f) => [f, readFileSync(join(root, f), "utf8")]);

  test("XRAY Workspace is never shortened to XR Workspace", () => {
    for (const [file, body] of text) assert.ok(!/\bXR Workspace\b/.test(body), file);
  });

  test("nothing here is called a bridge", () => {
    for (const [file, body] of text) {
      // The kit copies are the reference's own files and are not edited here.
      if (file.includes("workspace-kit")) continue;
      assert.ok(!/\bbridge\b/i.test(body), file);
    }
  });

  test("no em or en dashes in the guides", () => {
    for (const [file, body] of text.filter(([f]) => f.endsWith(".md"))) assert.ok(!/[\u2013\u2014]/.test(body), file);
  });
});
