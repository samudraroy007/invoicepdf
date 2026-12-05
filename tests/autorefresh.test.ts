// AutoRefresh's schedule (lib/autorefresh.ts), on fake timers: backoff, resets, overlap, visibility, stopping, cleanup.
import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { autoRefresher, statusKey } from "../lib/autorefresh.ts";

class FakeDoc extends EventTarget {
  hidden = false;
  listeners = 0;
  addEventListener(...a: Parameters<EventTarget["addEventListener"]>) { this.listeners++; super.addEventListener(...a); }
  removeEventListener(...a: Parameters<EventTarget["removeEventListener"]>) { this.listeners--; super.removeEventListener(...a); }
  show(visible: boolean) { this.hidden = !visible; this.dispatchEvent(new Event("visibilitychange")); }
}

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = new FakeDoc();
  const refresh = mock.fn();
  const ctl = autoRefresher(refresh, doc);
  /** Advance `ms` and return how many refreshes happened in that window. */
  const after = (ms: number) => { const before = refresh.mock.callCount(); t.mock.timers.tick(ms); return refresh.mock.callCount() - before; };
  return { doc, refresh, ctl, after };
}

test("backs off 2s, 5s, 10s, then every 15s", (t) => {
  const { ctl, after } = setup(t);
  ctl.set({ active: true, pending: false, key: "processing:1" });
  assert.equal(after(1999), 0);
  assert.equal(after(1), 1); // t=2s
  assert.equal(after(4999), 0);
  assert.equal(after(1), 1); // t=7s
  assert.equal(after(9999), 0);
  assert.equal(after(1), 1); // t=17s
  for (let i = 0; i < 3; i++) {
    assert.equal(after(14999), 0);
    assert.equal(after(1), 1); // capped at 15s
  }
});

test("a status change starts over at 2s; a re-render with the same statuses keeps the backoff", (t) => {
  const { ctl, after } = setup(t);
  ctl.set({ active: true, pending: false, key: "processing:2" });
  after(2000); after(5000); // now waiting 10s
  ctl.set({ active: true, pending: false, key: "processing:2" }); // refreshed, nothing changed
  assert.equal(after(9999), 0);
  assert.equal(after(1), 1);
  ctl.set({ active: true, pending: false, key: "processing:1,ready:1" }); // one finished
  assert.equal(after(1999), 0);
  assert.equal(after(1), 1);
});

test("stops when nothing is queued or processing, and a new processing cycle starts again at 2s", (t) => {
  const { ctl, after } = setup(t);
  ctl.set({ active: true, pending: false, key: "queued:1" });
  after(2000); after(5000);
  ctl.set({ active: false, pending: false, key: "ready:1" });
  assert.equal(after(60_000), 0);
  ctl.set({ active: true, pending: false, key: "queued:1,ready:1" }); // new upload
  assert.equal(after(2000), 1);
});

test("never starts a refresh while the previous one is still in flight, and keeps ticking afterwards", (t) => {
  const { ctl, after } = setup(t);
  ctl.set({ active: true, pending: false, key: "processing:1" });
  assert.equal(after(2000), 1);
  ctl.set({ active: true, pending: true, key: "processing:1" }); // slow refresh
  assert.equal(after(5000), 0); // skipped, not doubled
  ctl.set({ active: true, pending: false, key: "processing:1" });
  assert.equal(after(10_000), 1); // the schedule carried on without a fresh render
});

test("pauses while the tab is hidden and resumes at 2s when it is shown again", (t) => {
  const { doc, ctl, after } = setup(t);
  ctl.set({ active: true, pending: false, key: "processing:1" });
  after(2000); after(5000); // now waiting 10s
  doc.show(false);
  assert.equal(after(120_000), 0);
  doc.show(true);
  assert.equal(after(1999), 0);
  assert.equal(after(1), 1);
});

test("starting hidden waits for the tab to be shown; showing it when idle does nothing", (t) => {
  const { doc, ctl, after } = setup(t);
  doc.hidden = true;
  ctl.set({ active: true, pending: false, key: "queued:1" });
  assert.equal(after(60_000), 0);
  doc.show(true);
  assert.equal(after(2000), 1);
  ctl.set({ active: false, pending: false, key: "ready:1" });
  doc.show(false); doc.show(true);
  assert.equal(after(60_000), 0);
});

test("stop() (navigating away) clears the timer and the visibility listener", (t) => {
  const { doc, ctl, after } = setup(t);
  ctl.set({ active: true, pending: false, key: "processing:1" });
  assert.equal(doc.listeners, 1);
  ctl.stop();
  assert.equal(doc.listeners, 0);
  doc.show(true);
  assert.equal(after(60_000), 0);
});

test("statusKey: per-status counts, independent of order", () => {
  assert.equal(statusKey([]), "");
  assert.equal(statusKey([{ status: "ready" }, { status: "processing" }, { status: "ready" }]), "processing:1,ready:2");
  assert.equal(statusKey([{ status: "ready" }, { status: "ready" }, { status: "processing" }]), "processing:1,ready:2");
  assert.notEqual(statusKey([{ status: "processing" }]), statusKey([{ status: "ready" }]));
});
