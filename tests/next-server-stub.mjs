// Real next/server, except after(): outside a Next request it throws, so tests queue the callbacks and run them.
export * from "next/server.js";

export const pending = [];
export const after = (fn) => void pending.push(fn);
export const runAfter = async () => {
  while (pending.length) await pending.shift()();
};
