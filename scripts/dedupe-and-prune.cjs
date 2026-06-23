#!/usr/bin/env node
// One-shot cleanup for existing events:
//   1. DEDUPE: group rows by (lower(name), date). For each group with >1 row,
//      pick the "best" record (most fields populated; URL > no URL), merge the
//      other rows' non-empty fields into it, then delete the others.
//   2. PRUNE: optionally delete events that fail the new quality gate
//      (no URL or no start_time) when --prune-no-link is passed.
//
// Always run with --dry-run first.
//
// Flags:
//   --dry-run              report without writing
//   --prune-no-link        also delete events with no URL or no start_time
//   --upcoming-only        limit prune to events with date >= today (default
//                          when --prune-no-link is set; pass --include-past
//                          to also prune historical events)
//   --include-past         remove the upcoming-only safety
//
// The dedupe step has no flag — it always runs (modulo --dry-run).

const path = require("path");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, "..");
const DB_PATH = process.env.DB_PATH || path.join(ROOT, "events.db");

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const PRUNE_NO_LINK = args.includes("--prune-no-link");
const INCLUDE_PAST = args.includes("--include-past");

function hasValue(v) {
  return v !== null && v !== undefined && String(v).trim() !== "";
}

/** Score a row by how "complete" it is. Higher = better, used to pick which
 *  row to keep when merging duplicates. */
function completeness(row) {
  let s = 0;
  if (hasValue(row.url)) s += 100;          // URL is the most valuable field
  if (hasValue(row.start_time)) s += 30;
  if (hasValue(row.end_time)) s += 10;
  if (hasValue(row.location)) s += 15;
  if (hasValue(row.description) && row.description.length > 30) s += 5;
  if (hasValue(row.airtable_record_id)) s += 1; // tiebreaker — prefer existing AT rec
  return s;
}

function mergeInto(dst, src) {
  const out = {};
  const fields = ["start_time", "end_time", "end_date", "location", "url", "description"];
  for (const f of fields) {
    if (!hasValue(dst[f]) && hasValue(src[f])) out[f] = src[f];
  }
  // Prefer a longer description.
  if (hasValue(src.description) && hasValue(dst.description)
      && src.description.length > dst.description.length + 20) {
    out.description = src.description;
  }
  return out;
}

(async () => {
  const db = new Database(DB_PATH);
  const allEvents = db.prepare("SELECT * FROM events").all();
  console.log(`loaded ${allEvents.length} events from ${DB_PATH}`);
  console.log(`dry-run=${DRY_RUN}  prune-no-link=${PRUNE_NO_LINK}  include-past=${INCLUDE_PAST}`);
  console.log();

  // ─── 1. dedupe ─────────────────────────────────────────────────────────
  const groups = new Map();
  for (const ev of allEvents) {
    const key = `${(ev.name || "").toLowerCase().trim()}|${ev.date}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ev);
  }

  let dupeGroups = 0;
  let merged = 0;
  let deleted = 0;
  for (const [key, rows] of groups) {
    if (rows.length < 2) continue;
    dupeGroups++;
    // Sort so most-complete is first
    rows.sort((a, b) => completeness(b) - completeness(a));
    const keeper = rows[0];
    const losers = rows.slice(1);
    const sample = `"${keeper.name.slice(0, 35)}" on ${keeper.date}`;
    const mergeFields = {};
    for (const loser of losers) {
      Object.assign(mergeFields, mergeInto({ ...keeper, ...mergeFields }, loser));
    }
    const willMerge = Object.keys(mergeFields).length > 0;
    console.log(`  ${sample}: keep ${keeper.hash.slice(0, 8)} (score ${completeness(keeper)}), drop ${losers.length}` +
      (willMerge ? `, merge ${Object.keys(mergeFields).join(",")}` : ""));
    if (!DRY_RUN) {
      const tx = db.transaction(() => {
        if (willMerge) {
          const sets = Object.keys(mergeFields).map((k) => `${k} = ?`).join(", ");
          db.prepare(`UPDATE events SET ${sets} WHERE hash = ?`)
            .run(...Object.values(mergeFields), keeper.hash);
          merged++;
        }
        for (const loser of losers) {
          db.prepare("DELETE FROM events WHERE hash = ?").run(loser.hash);
          deleted++;
        }
      });
      tx();
    } else {
      if (willMerge) merged++;
      deleted += losers.length;
    }
  }
  console.log();
  console.log(`dedupe: ${dupeGroups} duplicate groups, ${merged} merged, ${deleted} rows deleted`);

  // ─── 2. prune (optional) ───────────────────────────────────────────────
  if (PRUNE_NO_LINK) {
    console.log();
    const today = new Date().toISOString().slice(0, 10);
    const where = INCLUDE_PAST
      ? "(url IS NULL OR url = '' OR start_time IS NULL OR start_time = '')"
      : "(url IS NULL OR url = '' OR start_time IS NULL OR start_time = '') AND date >= ?";
    const params = INCLUDE_PAST ? [] : [today];
    const candidates = db.prepare(`SELECT hash, date, name, url, start_time FROM events WHERE ${where} ORDER BY date`).all(...params);
    console.log(`prune candidates: ${candidates.length} events failing the quality gate`);
    for (const c of candidates.slice(0, 12)) {
      const why = !hasValue(c.url) ? "no-url" : "no-time";
      console.log(`  ${c.date}  [${why}]  ${(c.name || "").slice(0, 60)}`);
    }
    if (candidates.length > 12) console.log(`  …and ${candidates.length - 12} more`);
    if (!DRY_RUN) {
      const stmt = db.prepare(`DELETE FROM events WHERE ${where}`);
      const r = stmt.run(...params);
      console.log(`pruned: ${r.changes} events`);
    }
  }

  db.close();
})().catch((e) => { console.error("FATAL:", e); process.exit(1); });
