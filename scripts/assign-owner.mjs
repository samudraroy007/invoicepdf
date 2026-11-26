// One-time, operator-run: gives documents stored before ownership existed (no userId) to ONE account you name.
// The app never does this on its own: unowned documents stay hidden from every user until you run it.
//
//   npm run assign-owner                                      list unowned documents and exports, change nothing
//   npm run assign-owner -- --user <supabase-user-uuid>       show what would be assigned, change nothing
//   npm run assign-owner -- --user <uuid> --apply             assign every unowned document
//   npm run assign-owner -- --user <uuid> --ids a,b --apply   assign only these documents
//
// Find the user id in Supabase: Authentication > Users > the account > User UID.
// Stop the dev server before --apply (a running server's next write could undo it). Before writing, db.json is copied to backups/. Nothing is deleted; already owned documents are never changed.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
const user = opt("--user");
const only = opt("--ids")?.split(",").filter(Boolean);
const apply = args.includes("--apply");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (user !== undefined && !UUID.test(user)) throw new Error("--user must be the account's Supabase user UUID.");
if (apply && !user) throw new Error("--apply needs --user <uuid>.");

const file = path.resolve(process.env.DATA_DIR ?? "data", "db.json");
if (!fs.existsSync(file)) { console.log(`No store at ${file}: nothing to assign.`); process.exit(0); }
const db = JSON.parse(fs.readFileSync(file, "utf8")); // a corrupt file throws here, before anything is written

const unowned = db.documents.filter((d) => !d.userId);
const picked = only ? unowned.filter((d) => only.includes(d.id)) : unowned;
for (const id of only ?? []) if (!picked.some((d) => d.id === id)) console.warn(`Skipping ${id}: not found or already owned.`);
const ids = new Set(picked.map((d) => d.id));
// An export record moves with its documents only when every document in it goes to this same user.
const exports = db.exports.filter((e) => !e.userId && e.docIds.length && e.docIds.every((id) => ids.has(id)));

console.log(`Unowned: ${unowned.length} document(s), ${db.exports.filter((e) => !e.userId).length} export record(s).`);
for (const d of picked) console.log(`  ${d.id}  ${d.createdAt}  ${d.fileName}`);
if (!user) { console.log("Pass --user <uuid> to assign them."); process.exit(0); }
console.log(`${apply ? "Assigning" : "Would assign"} ${picked.length} document(s) and ${exports.length} export record(s) to ${user}.`);
if (!apply) { console.log("Dry run: nothing changed. Add --apply to write."); process.exit(0); }
if (!picked.length) process.exit(0);

const backup = path.resolve("backups", `db-before-assign-owner-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
fs.mkdirSync(path.dirname(backup), { recursive: true });
fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);

for (const d of picked) d.userId = user;
for (const e of exports) e.userId = user;
fs.writeFileSync(file + ".tmp", JSON.stringify(db, null, 2));
fs.renameSync(file + ".tmp", file);
console.log(`Done. Backup of the previous store: ${backup}`);
