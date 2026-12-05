// Account deletion: files first, then the auth user. Storage and the admin client are in-memory fakes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { deleteAccount, removeUserObjects } from "../lib/account.ts";
import type { Doc } from "../lib/schema.ts";
import { mockStorage } from "./storage-mock.ts";
import { mutateStore, readStore } from "./store.ts";
import { USER_A, USER_B } from "./supabase-server-stub.mjs";

function add(userId: string): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId, fileName: "a.pdf", size: 1, pages: 1, status: "needs_review", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
  mutateStore((db) => void db.documents.push(d));
  return d;
}

function admin(deleteError: unknown = null) {
  const m = mockStorage();
  const deleted: string[] = [];
  const client = Object.assign(m.client, { auth: { admin: { deleteUser: async (id: string) => (deleted.push(id), { error: deleteError }) } } }) as unknown as SupabaseClient;
  return { m, client, deleted };
}

test("removes only the user's own documents, then deletes the auth user", async () => {
  add(USER_A); add(USER_A); const other = add(USER_B);
  const a = admin();
  await deleteAccount(USER_A, a.client);
  assert.deepEqual(readStore().documents.map((d) => d.id), [other.id]);
  assert.deepEqual(a.deleted, [USER_A]);
});

test("a failed auth delete is reported, not swallowed", async () => {
  await assert.rejects(deleteAccount(USER_A, admin({ message: "boom" }).client), { code: "unavailable" });
});

test("rejects anything but a UUID before touching data", async () => {
  const a = admin();
  await assert.rejects(deleteAccount("local", a.client), { code: "validation" });
  assert.deepEqual(a.deleted, []);
});

test("storage sweep empties the user's prefix only, and stops on errors", async () => {
  const { m, client } = admin();
  for (let i = 0; i < 3; i++) m.objects.set(`${USER_A}/${randomUUID()}.pdf`, { bytes: Buffer.from("x") });
  m.objects.set(`${USER_B}/keep.pdf`, { bytes: Buffer.from("x") });
  await removeUserObjects(client, USER_A);
  assert.deepEqual([...m.objects.keys()], [`${USER_B}/keep.pdf`]);
  m.state.fail = { status: 500 };
  await assert.rejects(removeUserObjects(client, USER_B), { code: "unavailable" });
  assert.equal(m.objects.size, 1, "nothing removed after a failed list");
});
