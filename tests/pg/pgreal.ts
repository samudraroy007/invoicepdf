// Real-PostgreSQL harness for multi-connection tests (locks, SKIP LOCKED, deadlocks). The same migrations and the same
// Supabase stand-ins as tests/pglite.ts, but on the local throwaway server 127.0.0.1:54329, database phaseb_test, with
// every connection independent. Never reads .env.local or any file: the connection string comes only from the
// PHASEB_PG_URL environment variable, and is never logged. Nothing here runs at import time.
import fs from "node:fs";
import { Client } from "pg";
import { SUPABASE_STANDIN } from "../pglite.ts";
import { assertServerIsTarget, parseTarget, TARGET_LABEL, type Conn } from "./target.ts";

export const enabled = !!process.env.PHASEB_PG_URL;
const opened = new Set<Client>();
const verified = new WeakSet<Client>();

/** Opens a new, independent, verified connection. Refuses (and closes) anything that is not the exact local target. */
export async function connect(): Promise<Client> {
  const c: Conn = parseTarget(process.env.PHASEB_PG_URL);
  const client = new Client({ ...c, connectionTimeoutMillis: 5000, application_name: "phaseb-test" });
  client.on("error", () => {}); // a dropped test connection surfaces on its next query
  try {
    await client.connect();
    await verify(client);
  } catch (e) {
    await client.end().catch(() => {});
    throw new Error(`PostgreSQL test connection failed: ${(e as Error).message.replace(c.password || "\0", "***")}`);
  }
  opened.add(client);
  verified.add(client);
  return client;
}

/** Asks the server who it is, independent of what the client was told. */
async function verify(client: Client) {
  const { rows } = await client.query<{ db: string; addr: string | null; port: number }>(
    "select current_database() as db, host(inet_server_addr()) as addr, inet_server_port() as port");
  assertServerIsTarget(rows[0]);
}

export async function closeAll() {
  await Promise.all([...opened].map((c) => c.end().catch(() => {})));
  opened.clear();
}

// The stand-in's roles are created by the harness instead (idempotent, because roles belong to the whole cluster).
const ROLE = /create role [^;]+;/g;
const standIn = () => {
  if ((SUPABASE_STANDIN.match(ROLE) ?? []).length !== 3) throw new Error("tests/pglite.ts SUPABASE_STANDIN changed: review tests/pg/pgreal.ts");
  return SUPABASE_STANDIN.replace(ROLE, "");
};

/**
 * Destroys and recreates everything the migrations own (schemas public, auth, storage) and the cron and net stand-ins in phaseb_test. Fails closed:
 * the connection must have been opened by connect() and the server must still confirm the exact target. Logs the target.
 */
export async function reset(client: Client) {
  if (!verified.has(client)) throw new Error("reset refused: not a connection opened by connect()");
  await verify(client);
  console.info(`[pg-test] RESET ${TARGET_LABEL}: dropping schemas public, auth, storage, cron, net`);
  await client.query("begin");
  try {
    await client.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
      end $$;
      alter role service_role bypassrls;
      drop schema if exists public cascade;
      drop schema if exists auth cascade;
      drop schema if exists storage cascade;
      drop schema if exists cron cascade;
      drop schema if exists net cascade;
      create schema public;
      grant usage on schema public to public;`);
    await client.query(standIn());
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  }
}

/** Applies every file in supabase/migrations in order, each in its own transaction, on this one connection. */
export async function migrate(client: Client, upTo?: string) {
  if (!verified.has(client)) throw new Error("migrate refused: not a connection opened by connect()");
  await verify(client);
  for (const f of fs.readdirSync("supabase/migrations").filter((x) => x.endsWith(".sql") && (!upTo || x < upTo)).sort()) {
    const sql = fs.readFileSync(`supabase/migrations/${f}`, "utf8");
    const own = /^begin;/im.test(sql); // a file with its own BEGIN/COMMIT is run as the SQL Editor would run it
    if (!own) await client.query("begin");
    try {
      await client.query(sql);
      if (!own) await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw new Error(`migration ${f} failed: ${(e as Error).message}`);
    }
  }
}

/** One transaction as service_role (what the server-side repository uses): role is local to the transaction. */
export async function asService<T>(client: Client, sql: string, params: unknown[] = []) {
  return inTx<T>(client, "service_role", null, sql, params);
}

/** One transaction as a signed-in user (or anon when user is null), the way PostgREST sets role and JWT subject. */
export async function asUser<T>(client: Client, user: string | null, sql: string, params: unknown[] = []) {
  return inTx<T>(client, user ? "authenticated" : "anon", user ?? "", sql, params);
}

async function inTx<T>(client: Client, role: string, sub: string | null, sql: string, params: unknown[]) {
  await client.query("begin");
  try {
    await client.query(`set local role ${role}`);
    if (sub !== null) await client.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await client.query(sql, params as unknown[]);
    await client.query("commit");
    return r as unknown as { rows: T[] };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  }
}

/** Starts a transaction as service_role and keeps it open: for tests that hold locks while other connections act. */
export async function beginService(client: Client) {
  await client.query("begin");
  await client.query("set local role service_role");
  return {
    query: <T>(sql: string, params: unknown[] = []) => client.query(sql, params as unknown[]) as unknown as Promise<{ rows: T[] }>,
    commit: () => client.query("commit"),
    rollback: () => client.query("rollback"),
  };
}
