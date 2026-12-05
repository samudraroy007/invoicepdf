// Run by tests/current-user-cache.test.ts under --conditions=react-server: renders server trees with Next's own React
// Flight renderer and the REAL lib/supabase/server.ts (cookies and the Auth server faked), printing JSON results.
import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

const root = pathToFileURL(process.cwd() + path.sep);
const compiled = (p) => new URL(`node_modules/next/dist/compiled/${p}`, root).href;
const request = new AsyncLocalStorage(); // stands in for Next's per-request cookie store
globalThis.__probe = { request, getUserCalls: [] };

registerHooks({
  resolve(spec, ctx, next) {
    // Next aliases "react" in server code to its compiled react-server build; match it so the renderer and cache() agree.
    if (spec === "react" || spec === "next/dist/compiled/react") return { url: compiled("react/react.react-server.js"), shortCircuit: true };
    if (spec === "react-dom" || spec === "next/dist/compiled/react-dom") return { url: compiled("react-dom/react-dom.react-server.js"), shortCircuit: true };
    if (spec === "server-only") return { url: new URL("node_modules/server-only/empty.js", root).href, shortCircuit: true };
    if (spec === "./config") return next("./config.ts", ctx);
    if (spec === "next/headers" || spec === "@supabase/ssr") return { url: `fake:${spec}`, shortCircuit: true };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url === "fake:next/headers")
      return { format: "module", shortCircuit: true, source: `
        export async function cookies() {
          const jar = globalThis.__probe.request.getStore();
          return { getAll: () => [{ name: "sb", value: jar.user }], set() {} };
        }` };
    if (url === "fake:@supabase/ssr")
      return { format: "module", shortCircuit: true, source: `
        export function createServerClient(_u, _k, { cookies }) {
          return { auth: { async getUser() {
            const who = cookies.getAll()[0].value;
            globalThis.__probe.getUserCalls.push(who);
            await new Promise((r) => setTimeout(r, 5)); // an Auth round trip, so concurrent renders overlap
            return { data: { user: who === "none" ? null : { id: who } } };
          } } };
        }` };
    return next(url, ctx);
  },
});

const React = (await import(compiled("react/react.react-server.js"))).default;
const { renderToPipeableStream } = (await import(compiled("react-server-dom-webpack/server.node.js"))).default;
const { currentUser } = await import(new URL("lib/supabase/server.ts", root).href);

/** A layout and a page that each ask for the user, like app/app/layout.tsx and app/app/page.tsx. */
async function Part({ name }) {
  const u = await currentUser();
  return React.createElement("i", null, `${name}:${u?.id ?? "null"}`);
}
const Tree = () => React.createElement("b", null, React.createElement(Part, { name: "layout" }), React.createElement(Part, { name: "page" }), React.createElement(Part, { name: "sidebar" }));

function render(user) {
  return request.run({ user }, () => new Promise((resolve, reject) => {
    const out = new PassThrough();
    let text = "";
    out.on("data", (c) => (text += c));
    out.on("end", () => resolve([...text.matchAll(/(layout|page|sidebar):([\w-]+)/g)].map((m) => m[0])));
    renderToPipeableStream(React.createElement(Tree), {}, { onError: reject }).pipe(out);
  }));
}

const renders = await Promise.all([render("user-a"), render("user-b"), render("none"), render("user-a")]);
// Outside a render (route handlers, server actions) cache() must not memoize: every call asks the Auth server.
const before = globalThis.__probe.getUserCalls.length;
await request.run({ user: "user-c" }, async () => { await currentUser(); await currentUser(); });
console.log(JSON.stringify({ renders, calls: globalThis.__probe.getUserCalls.slice(0, before), outsideRenderCalls: globalThis.__probe.getUserCalls.length - before }));
