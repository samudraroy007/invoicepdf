// Imported by tests/proxy.test.ts only: swaps @supabase/ssr for a client driven by globalThis.__fakeSupabase.
import { registerHooks } from "node:module";

export const fake = { claims: false, user: "ok", refresh: false, calls: [] };
globalThis.__fakeSupabase = fake;

registerHooks({
  resolve: (spec, ctx, next) => (spec === "@supabase/ssr" ? { url: "fake:supabase-ssr", shortCircuit: true } : next(spec, ctx)),
  load: (url, ctx, next) => (url === "fake:supabase-ssr" ? { format: "module", shortCircuit: true, source: `
    export function createServerClient(_url, _key, { cookies }) {
      const f = globalThis.__fakeSupabase;
      return { auth: {
        async getClaims() {
          f.calls.push("getClaims");
          if (f.refresh) cookies.setAll([{ name: "sb-test-auth-token", value: "refreshed", options: { path: "/" } }], { "cache-control": "private, no-store" });
          return { data: f.claims ? { claims: { sub: "user-1" } } : null, error: null };
        },
        async getUser() {
          f.calls.push("getUser");
          if (f.user === "error") return { data: { user: null }, error: { message: "session_not_found", status: 403 } };
          return { data: { user: f.user === "ok" ? { id: "user-1" } : null }, error: null };
        },
      } };
    }` } : next(url, ctx)),
});
