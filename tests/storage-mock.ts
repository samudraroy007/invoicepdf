// In-memory stand-in for supabase.storage: no network. `fail` makes the next call return that error.
import type { SupabaseClient } from "@supabase/supabase-js";

export function mockStorage() {
  const objects = new Map<string, { bytes: Buffer; contentType?: string }>();
  const calls: { buckets: string[]; upserts: unknown[]; signed: string[] } = { buckets: [], upserts: [], signed: [] };
  const state: { fail?: unknown } = {};
  const take = () => {
    const f = state.fail;
    state.fail = undefined;
    return f;
  };
  const client = {
    storage: {
      from(bucket: string) {
        calls.buckets.push(bucket);
        return {
          async upload(key: string, body: Buffer | Uint8Array, opts: { contentType?: string; upsert?: boolean }) {
            calls.upserts.push(opts.upsert);
            const error = take();
            if (error) return { data: null, error };
            if (objects.has(key) && !opts.upsert) return { data: null, error: { status: 409, message: "The resource already exists" } };
            objects.set(key, { bytes: Buffer.from(body), contentType: opts.contentType });
            return { data: { path: key }, error: null };
          },
          // Like storage-js: a thenable for a Blob, with asStream() for a ReadableStream.
          download(key: string) {
            const result = (async () => {
              const error = take();
              if (error) return { data: null, error };
              const o = objects.get(key);
              if (!o) return { data: null, error: { status: 400, message: "Object not found" } };
              return { data: new Blob([new Uint8Array(o.bytes)]), error: null };
            })();
            return Object.assign(result, { asStream: () => result.then((r) => (r.data ? { data: r.data.stream(), error: null } : r)) });
          },
          // Direct uploads: a signed upload URL for exactly one key, and the stored object's size.
          async createSignedUploadUrl(key: string) {
            const error = take();
            if (error) return { data: null, error };
            calls.signed.push(key);
            return { data: { signedUrl: `https://test.supabase.invalid/storage/v1/object/upload/sign/${bucket}/${key}?token=t0k3n`, token: "t0k3n", path: key }, error: null };
          },
          async info(key: string) {
            const o = objects.get(key);
            return o ? { data: { size: o.bytes.length }, error: null } : { data: null, error: { status: 400, message: "Object not found" } };
          },
          // Files directly under `prefix/`, like storage-js list().
          async list(prefix: string, opts: { limit?: number } = {}) {
            const error = take();
            if (error) return { data: null, error };
            const names = [...objects.keys()].filter((k) => k.startsWith(`${prefix}/`)).map((k) => k.slice(prefix.length + 1));
            return { data: names.slice(0, opts.limit ?? 100).map((name) => ({ name })), error: null };
          },
          async remove(keys: string[]) {
            const error = take();
            if (error) return { data: null, error };
            return { data: keys.filter((k) => objects.delete(k)).map((name) => ({ name })), error: null };
          },
        };
      },
    },
  } as unknown as SupabaseClient;
  return { client, objects, calls, state };
}
