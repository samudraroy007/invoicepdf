// Team invitations need the invited person's yes, accepting the Terms is recorded, and requests are counted per minute:
// on the real migrations (PGlite).
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as teamRoute from "../app/api/team/route.ts";
import * as exportRoute from "../app/api/account/export/route.ts";
import { workspace, workspaceDb } from "../lib/owner.ts";
import { addMember, pendingInvite } from "../lib/team.ts";
import { hasAcceptedTerms, recordTermsAccepted, TERMS_VERSION } from "../lib/terms.ts";
import { asService, asUser, givePlan, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const pg = new PGlite();
const B_MAIL = "victim@example.com";
workspaceDb.client = () => pgrest(pg);
process.env.DATA_STORE = "supabase";

const patch = (body: unknown) => teamRoute.PATCH(new Request("http://x/api/team", { method: "PATCH", body: JSON.stringify(body) }));
const asB = (confirmed = true) => signInAs(USER_B, { email: B_MAIL, email_confirmed_at: confirmed ? "2026-12-01T00:00:00Z" : null });

before(async () => {
  await migrate(pg);
  await pg.query("insert into auth.users (id, email) values ($1, 'boss@example.com'), ($2, $3)", [USER_A, USER_B, B_MAIL]);
  await givePlan(pg, [USER_A]);
});

test("being invited changes nothing until the person accepts; leaving takes them back to their own workspace", async () => {
  assert.equal(await addMember(USER_A, B_MAIL, "boss@example.com", Infinity), "added");
  asB();
  assert.equal((await workspace())!.ownerId, USER_B, "uploads must not go to someone who only typed this email");
  assert.deepEqual(await pendingInvite(B_MAIL), { ownerId: USER_A, from: "boss@example.com" });

  asB(false);
  assert.equal((await patch({ accept: USER_A })).status, 401, "an unconfirmed address proves nothing");
  asB();
  assert.equal((await patch({ accept: USER_B })).status, 404, "only the invitation that was shown");
  assert.equal((await patch({})).status, 404);
  assert.equal((await workspace())!.ownerId, USER_B);

  assert.equal((await patch({ accept: USER_A })).status, 200);
  const joined = (await workspace())!;
  assert.deepEqual([joined.ownerId, joined.member], [USER_A, true]);
  assert.equal(await pendingInvite(B_MAIL), null);

  assert.equal((await patch({ leave: true })).status, 200);
  assert.equal((await workspace())!.ownerId, USER_B);
});

test("a member's data download never contains the team owner's documents", async () => {
  await addMember(USER_A, B_MAIL, "boss@example.com", Infinity);
  asB();
  await patch({ accept: USER_A });
  const body = await (await exportRoute.GET()).json();
  assert.equal(body.profile.email, B_MAIL);
  for (const k of ["invoices", "statements", "exports", "clients", "templates"]) assert.equal(body[k], undefined, k);
  signInAs(null);
  assert.equal((await exportRoute.GET()).status, 401);
});

test("accepting the Terms is recorded with its version and time, and only the server can write it", async () => {
  assert.equal(await hasAcceptedTerms(USER_B), false);
  await assert.rejects(asUser(pg, USER_B, "update public.profiles set terms_version = 'x' where user_id = $1", [USER_B]), /permission denied/);
  await recordTermsAccepted(USER_B);
  assert.equal(await hasAcceptedTerms(USER_B), true);
  assert.equal(await hasAcceptedTerms(USER_A), false);
  const { rows } = await pg.query<{ v: string; at: Date }>("select terms_version v, terms_accepted_at at from public.profiles where user_id = $1", [USER_B]);
  assert.equal(rows[0].v, TERMS_VERSION);
  assert.ok(rows[0].at);
  await pg.query("update public.profiles set terms_version = 'older' where user_id = $1", [USER_B]);
  assert.equal(await hasAcceptedTerms(USER_B), false, "a new version asks again");
});

test("the request counter counts per bucket, clears old minutes and is closed to browsers", async () => {
  const hit = async (b: string) => (await asService<{ n: number }>(pg, "select public.hit_rate_limit($1) n", [b])).rows[0].n;
  await pg.query("insert into public.rate_limits (bucket, window_start) values ('old', now() - interval '1 hour')");
  const [a, b, other] = [await hit("u1"), await hit("u1"), await hit("u2")];
  assert.ok(b === a + 1 || b === 1, "one more, or a new minute began"); // the clock may cross a minute
  assert.equal(other, 1);
  assert.equal((await pg.query("select 1 from public.rate_limits where bucket = 'old'")).rows.length, 0);
  for (const u of [null, USER_B]) {
    await assert.rejects(asUser(pg, u, "select public.hit_rate_limit('u1')"), /permission denied/);
    await assert.rejects(asUser(pg, u, "select * from public.rate_limits"), /permission denied/);
  }
});
