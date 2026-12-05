// The admin hub's email block is enforced on auth.users itself, so every sign-up path is covered. Real migrations on PGlite.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "./pglite.ts";

test("a blocked email can't create an account or be switched to; others and unblocked ones can", async () => {
  const db = new PGlite();
  await migrate(db);
  const add = (email: string) => db.query("insert into auth.users (id, email) values ($1, $2)", [randomUUID(), email]);
  await db.query("insert into public.blocked_emails (email) values ('bad@example.com')");
  await assert.rejects(add("Bad@Example.com"), /blocked/);
  await add("ok@example.com");
  await assert.rejects(db.query("update auth.users set email = 'bad@example.com' where email = 'ok@example.com'"), /blocked/);
  await db.query("delete from public.blocked_emails");
  await add("bad@example.com");
});
