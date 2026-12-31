/**
 * TEST ONLY. A stand-in for the three Airtable calls the transport makes. It
 * is not Airtable and proves nothing about Airtable itself; it lets the app's
 * own behaviour be tested without a network or a real base.
 *
 * It does NOT evaluate formulas. It parses `filterByFormula` only as far as
 * the transport emits it:
 *
 *   AND({<org field>}="<literal>")
 *   AND({<org field>}="<literal>",{<owner field>}="<literal>")
 *
 * where a literal is double quoted with `\\` and `\"` as its only escapes.
 * Anything else, including a value that escaped its literal and added
 * `OR TRUE()`, is a 422, the way a formula Airtable could not run would be.
 * The org and owner it filters on come from that parse, compared as plain
 * strings against each row's cells: structured knowledge, not evaluation.
 *
 * Switches that model a store misbehaving:
 *   ignoreFilter: answer every row, whatever the filter (proves the app
 *                 filters again in code)
 */
export function createFakeAirtable({ token, baseId, tableId, orgField, ownerField, now = Date.now }) {
  /** id → { id, createdTime, fields } */
  const rows = new Map();
  const settings = { ignoreFilter: false };
  const formulas = [];
  let counter = 0;

  function nextId() {
    counter += 1;
    return `recFAKE${String(counter).padStart(10, "0")}`;
  }

  /** Add a row directly, the way someone typing in the client's base would. */
  function seed({ orgId, ownerEmail, title, titleField = "Name", fields = {} }) {
    const id = nextId();
    const record = {
      id,
      createdTime: new Date(now() + counter * 1000).toISOString(),
      fields: { [titleField]: title, ...fields, [orgField]: orgId, [ownerField]: ownerEmail },
    };
    rows.set(id, record);
    return structuredClone(record);
  }

  /** Parse the transport's own formula shape, or return null. */
  function parseFormula(formula) {
    let i = 0;
    const expect = (text) => {
      if (formula.startsWith(text, i)) {
        i += text.length;
        return true;
      }
      return false;
    };
    const field = () => {
      if (!expect("{")) return null;
      const end = formula.indexOf("}", i);
      if (end < 0) return null;
      const name = formula.slice(i, end);
      i = end + 1;
      return name;
    };
    const literal = () => {
      if (!expect('"')) return null;
      let out = "";
      while (i < formula.length) {
        const c = formula[i];
        if (c === "\\") {
          const next = formula[i + 1];
          if (next !== "\\" && next !== '"') return null;
          out += next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          return out;
        }
        out += c;
        i += 1;
      }
      return null;
    };
    const terms = [];
    if (!expect("AND(")) return null;
    for (;;) {
      const name = field();
      if (name === null || !expect("=")) return null;
      const value = literal();
      if (value === null) return null;
      terms.push([name, value]);
      if (expect(",")) continue;
      if (expect(")")) break;
      return null;
    }
    if (i !== formula.length) return null;
    if (terms.length === 1 && terms[0][0] === orgField) return { org: terms[0][1] };
    if (terms.length === 2 && terms[0][0] === orgField && terms[1][0] === ownerField) {
      return { org: terms[0][1], owner: terms[1][1] };
    }
    return null;
  }

  const json = (status, value) => ({ status, body: JSON.stringify(value) });
  const tablePath = `/v0/${baseId}/${tableId}`;

  /** The API, callable in process (the transport's fetch is routed here in tests). */
  async function api({ method, url, headers, body }) {
    if (headers.Authorization !== `Bearer ${token}`) return json(401, { error: { type: "AUTHENTICATION_REQUIRED" } });
    const { pathname, searchParams } = new URL(url);

    if (method === "GET" && pathname === tablePath) {
      const formula = searchParams.get("filterByFormula") ?? "";
      formulas.push(formula);
      const scope = parseFormula(formula);
      if (!scope) return json(422, { error: { type: "INVALID_FILTER_BY_FORMULA" } });
      const pageSize = Number(searchParams.get("pageSize") ?? 100);
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return json(422, { error: { type: "INVALID_REQUEST" } });
      const matching = [...rows.values()].filter(
        (row) =>
          settings.ignoreFilter ||
          (row.fields[orgField] === scope.org && (scope.owner === undefined || row.fields[ownerField] === scope.owner)),
      );
      const start = Number((searchParams.get("offset") ?? "itrFAKE/0").split("/")[1]) || 0;
      const page = matching.slice(start, start + pageSize);
      const next = start + pageSize < matching.length ? `itrFAKE/${start + pageSize}` : undefined;
      return json(200, { records: structuredClone(page), ...(next ? { offset: next } : {}) });
    }

    const one = pathname.startsWith(`${tablePath}/`) ? pathname.slice(tablePath.length + 1) : null;
    if (method === "GET" && one) {
      const row = rows.get(one);
      return row ? json(200, structuredClone(row)) : json(404, { error: "NOT_FOUND" });
    }

    if (method === "POST" && pathname === tablePath) {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return json(422, { error: { type: "INVALID_REQUEST_BODY" } });
      }
      if (typeof parsed?.fields !== "object" || parsed.fields === null) return json(422, { error: { type: "INVALID_REQUEST_BODY" } });
      const id = nextId();
      const record = { id, createdTime: new Date(now() + counter * 1000).toISOString(), fields: { ...parsed.fields } };
      rows.set(id, record);
      return json(200, structuredClone(record));
    }

    return json(404, { error: "NOT_FOUND" });
  }

  return {
    api,
    seed,
    settings,
    /** Every filterByFormula the fake was sent, in order. */
    formulas,
    /** A copy of the table, for assertions. */
    rows: () => [...rows.values()].map((row) => structuredClone(row)),
  };
}
