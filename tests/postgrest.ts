// Test-only stand-in for the supabase-js query builder (the subset lib/repo/supabase.ts uses), executing real SQL on
// PGlite as service_role, so the migrations' grants, constraints, triggers and save_document_state are exercised.
// Like PostgREST it returns { data, error }, with the uncapped row count when select() asks for it,
// gives JSON-shaped rows (to_jsonb) and caps every response at maxRows.
// No network: it never touches fetch or a real Supabase project.
import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { asService } from "./pglite.ts";

type Filter = { col: string; op: "=" | "<>" | ">" | "<" | "in" | "cs" | "isnull" | "notnull"; val: unknown };
type Opts = { maxRows?: number; beforeWrite?: (what: string) => Promise<void> | void; beforeSelect?: (table: string, filtered: string[]) => Promise<void> | void };

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad identifier ${s}`);
  return s;
};
const pick = (row: Record<string, unknown>, cols: string) =>
  cols === "*" ? row : Object.fromEntries(cols.split(",").map((c) => [c.trim(), row[c.trim()]]));

class Query {
  private kind: "select" | "insert" | "update" | "delete" | null = null;
  private cols = "*";
  private returning: string | null = null;
  private values: unknown;
  private filters: Filter[] = [];
  private orders: string[] = [];
  private lim?: number;
  private counted = false;
  private db: PGlite;
  private table: string;
  private opts: Opts;
  constructor(db: PGlite, table: string, opts: Opts) {
    [this.db, this.table, this.opts] = [db, table, opts];
  }

  select(cols = "*", o: { count?: "exact" } = {}) {
    this.counted = o.count === "exact";
    if (this.kind) this.returning = cols;
    else [this.kind, this.cols] = ["select", cols];
    return this;
  }
  insert(v: unknown) { [this.kind, this.values] = ["insert", v]; return this; }
  update(v: unknown) { [this.kind, this.values] = ["update", v]; return this; }
  delete() { this.kind = "delete"; return this; }
  eq(col: string, val: unknown) { this.filters.push({ col, op: "=", val }); return this; }
  neq(col: string, val: unknown) { this.filters.push({ col, op: "<>", val }); return this; }
  gt(col: string, val: unknown) { this.filters.push({ col, op: ">", val }); return this; }
  lt(col: string, val: unknown) { this.filters.push({ col, op: "<", val }); return this; }
  is(col: string) { this.filters.push({ col, op: "isnull", val: null }); return this; }
  not(col: string) { this.filters.push({ col, op: "notnull", val: null }); return this; } // only .not(col, "is", null)
  in(col: string, val: unknown[]) { this.filters.push({ col, op: "in", val }); return this; }
  contains(col: string, val: string) { this.filters.push({ col, op: "cs", val }); return this; } // jsonb @>, value as JSON text
  order(col: string, o: { ascending?: boolean } = {}) { this.orders.push(`t.${ident(col)} ${o.ascending === false ? "desc" : "asc"}`); return this; }
  limit(n: number) { this.lim = n; return this; }

  then<A, B>(ok: (r: { data: unknown; error: unknown; count?: number | null }) => A, fail?: (e: unknown) => B) {
    return this.exec().then(ok, fail);
  }

  private async exec() {
    try {
      const params: unknown[] = [];
      const p = (v: unknown) => (params.push(v), `$${params.length}`);
      const where = this.filters.length
        ? " where " + this.filters.map((f) => f.op === "in" ? `t.${ident(f.col)}::text = any(${p(f.val)}::text[])` : f.op === "isnull" ? `t.${ident(f.col)} is null` : f.op === "notnull" ? `t.${ident(f.col)} is not null` : f.op === "cs" ? `t.${ident(f.col)} @> ${p(f.val)}::jsonb` : `t.${ident(f.col)} ${f.op} ${p(f.val)}`).join(" and ")
        : "";
      const table = `public.${ident(this.table)}`;
      let sql: string;
      if (this.kind === "select") {
        await this.opts.beforeSelect?.(this.table, this.filters.map((f) => `${f.col} ${f.op}`));
        const limit = Math.min(this.lim ?? Infinity, this.opts.maxRows ?? 1000);
        sql = `select to_jsonb(t) as r${this.counted ? ", (count(*) over ())::int as n" : ""} from ${table} t${where}${this.orders.length ? " order by " + this.orders.join(", ") : ""} limit ${limit}`;
      } else {
        await this.opts.beforeWrite?.(`${this.kind} ${this.table}`);
        if (this.kind === "insert") {
          const list = Array.isArray(this.values) ? this.values : [this.values];
          const cols = Object.keys(list[0] as object).map(ident);
          sql = `insert into ${table} as t (${cols}) select ${cols} from jsonb_populate_recordset(null::${table}, ${p(JSON.stringify(list))}::jsonb) returning to_jsonb(t) as r`;
        } else if (this.kind === "update") {
          const cols = Object.keys(this.values as object).map(ident);
          sql = `update ${table} t set ${cols.map((c) => `${c} = v.${c}`)} from jsonb_populate_record(null::${table}, ${p(JSON.stringify(this.values))}::jsonb) v${where} returning to_jsonb(t) as r`;
        } else sql = `delete from ${table} t${where} returning to_jsonb(t) as r`;
      }
      // Like PostgREST's return=minimal: a write without .select() has no RETURNING, so it needs no SELECT grant.
      if (this.kind !== "select" && !this.returning) sql = sql.replace(/ returning to_jsonb\(t\) as r$/, "");
      const { rows } = await asService<{ r: Record<string, unknown>; n?: number }>(this.db, sql, params);
      const data = rows.map((x) => pick(x.r, this.kind === "select" ? this.cols : (this.returning ?? "*")));
      return { data: this.kind === "select" || this.returning ? data : null, error: null, count: this.counted ? rows[0]?.n ?? 0 : null };
    } catch (e) {
      return { data: null, error: { code: (e as { code?: string }).code, message: (e as Error).message } };
    }
  }
}

/** A client whose every call runs on `db`. beforeWrite runs before each insert/update/delete/rpc (to simulate races). */
export function pgrest(db: PGlite, opts: Opts = {}): SupabaseClient {
  return {
    from: (table: string) => new Query(db, table, opts),
    async rpc(fn: string, args: Record<string, unknown>) {
      try {
        await opts.beforeWrite?.(`rpc ${fn}`);
        const keys = Object.keys(args).map(ident);
        const vals = keys.map((k) => (args[k] !== null && typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]));
        const { rows } = await asService<{ r: unknown }>(db, `select to_jsonb(s) as r from public.${ident(fn)}(${keys.map((k, i) => `${k} => $${i + 1}`)}) s`, vals);
        return { data: rows[0]?.r ?? null, error: null }; // a non-set function: one object, as PostgREST returns it
      } catch (e) {
        return { data: null, error: { code: (e as { code?: string }).code, message: (e as Error).message } };
      }
    },
  } as unknown as SupabaseClient;
}
