import assert from "node:assert/strict";
import { test } from "node:test";
import { alert } from "../lib/alert.ts";

test("alerts carry no error message, are not repeated, and never throw", async (t) => {
  const bodies: string[] = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => { bodies.push(String(init!.body)); return new Response(null, { status: 204 }); });
  delete process.env.ALERT_WEBHOOK_URL;
  await alert("off");
  assert.equal(bodies.length, 0);
  process.env.ALERT_WEBHOOK_URL = "https://alerts.test/hook";
  t.after(() => delete process.env.ALERT_WEBHOOK_URL);
  const secret = new TypeError("supplier Acme, total 500");
  await alert("billing: cancel", secret);
  await alert("billing: cancel", secret);
  assert.deepEqual(bodies.map((b) => JSON.parse(b).content), ["InvoicePulls error: billing: cancel (TypeError)"]);
  fetchMock.mock.mockImplementation(async () => { throw new Error("offline"); });
  await alert("worker: run failed");
});
