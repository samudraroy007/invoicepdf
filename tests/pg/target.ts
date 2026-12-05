// The only database the real-PostgreSQL tests may touch: the local throwaway test server. Pure (no driver, no I/O) so
// the guard itself is unit-tested without a database. Everything fails closed: anything not an exact match is refused.
export const TARGET = { host: "127.0.0.1", port: 54329, database: "phaseb_test" } as const;
export const TARGET_LABEL = `${TARGET.host}:${TARGET.port}/${TARGET.database}`;

export type Conn = { host: string; port: number; database: string; user: string; password: string };

/**
 * Parses a postgres:// URL into explicit connection settings, or throws a generic error. Error text never contains the
 * URL, user or password. The URL is parsed here and handed to the driver as separate fields, so nothing in a query
 * string (host=, hostaddr=, port=, dbname=, service=, options=) can redirect the connection.
 */
export function parseTarget(url: string | undefined): Conn {
  const refuse = (why: string): never => {
    throw new Error(`PostgreSQL test target refused: ${why}. Only ${TARGET_LABEL} is allowed.`);
  };
  if (!url) return refuse("PHASEB_PG_URL is not set");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refuse("not a valid URL");
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") refuse("scheme must be postgres://");
  if (u.hostname !== TARGET.host) refuse("host must be exactly 127.0.0.1");
  if (u.port !== String(TARGET.port)) refuse("port must be explicitly 54329");
  if (u.pathname !== `/${TARGET.database}`) refuse("database must be phaseb_test");
  if (u.search || u.hash) refuse("no query string or fragment is allowed");
  if (!u.username) refuse("a user is required");
  return { host: TARGET.host, port: TARGET.port, database: TARGET.database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

/** What the server itself reports for a live connection: must be the same exact target, whatever the client was told. */
export function assertServerIsTarget(r: { db: string; addr: string | null; port: number | string }) {
  if (r.db !== TARGET.database || Number(r.port) !== TARGET.port || (r.addr !== null && r.addr !== TARGET.host))
    throw new Error(`PostgreSQL test target refused: the server is not ${TARGET_LABEL}.`);
}
