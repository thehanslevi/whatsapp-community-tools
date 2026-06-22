#!/usr/bin/env node
// One-shot: repair events that were saved as all-day (null start_time) but
// have URLs containing structured event data. Goes straight to the authoritative
// source (JSON-LD Event schema, Luma embedded start_at/end_at, Open Graph event
// meta) — no Gemini, no LLM, deterministic.
//
// Usage:
//   node scripts/repair-all-day-events.cjs              # repair all
//   node scripts/repair-all-day-events.cjs --dry-run    # report what would change
//   node scripts/repair-all-day-events.cjs --limit 10   # cap to first 10

const path = require("path");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, "..");
const DB_PATH = process.env.DB_PATH || path.join(ROOT, "events.db");
const TZ = "America/New_York";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const LIMIT_FLAG = args.indexOf("--limit");
const LIMIT = LIMIT_FLAG >= 0 ? parseInt(args[LIMIT_FLAG + 1], 10) : null;

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

async function fetchPage(url, redirectDepth = 0) {
  if (redirectDepth > 5) return null;
  try {
    const u = new URL(url);
    // SSRF guard
    if (["localhost", "127.0.0.1"].includes(u.hostname)) return null;
    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(u.hostname)) return null;
  } catch { return null; }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      redirect: "manual",
    });
    clearTimeout(timer);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return null;
      return fetchPage(new URL(loc, url).toString(), redirectDepth + 1);
    }
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (!/text\/html|application\/xhtml/.test(ct)) return null;
    return await res.text();
  } catch {
    clearTimeout(timer);
    return null;
  }
}

/**
 * Extract event start/end times from an HTML page using only authoritative
 * structured data. Mirrors src/verifier.ts extractStructuredEventData but
 * returns parsed values directly instead of a text block.
 */
function extractEventTimes(html) {
  // 1. JSON-LD Event schema
  const ldBlocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of ldBlocks) {
    try {
      const data = JSON.parse(m[1].trim());
      const nodes = Array.isArray(data) ? data : [data];
      for (const node of nodes) {
        const t = node && (node["@type"] || node.type);
        if (t === "Event" || (Array.isArray(t) && t.includes("Event"))) {
          if (node.startDate) {
            return {
              startDate: String(node.startDate),
              endDate: node.endDate ? String(node.endDate) : null,
              source: "ld+json",
            };
          }
        }
      }
    } catch { /* malformed */ }
  }

  // 2. Luma-style embedded state. Both fields appear multiple times in the
  // Next.js __NEXT_DATA__ payload; first ISO occurrence wins.
  const ls = html.match(/"start_at"\s*:\s*"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[^"]*)"/);
  const le = html.match(/"end_at"\s*:\s*"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[^"]*)"/);
  if (ls) return { startDate: ls[1], endDate: le ? le[1] : null, source: "luma" };

  // 3. Open Graph event meta
  const ogs = html.match(/<meta[^>]+(?:name|property)=["']event:start_time["'][^>]+content=["']([^"']+)["']/i);
  const oge = html.match(/<meta[^>]+(?:name|property)=["']event:end_time["'][^>]+content=["']([^"']+)["']/i);
  if (ogs) return { startDate: ogs[1], endDate: oge ? oge[1] : null, source: "og" };

  return null;
}

/** Parse ISO 8601 datetime to local-timezone date + time pair. */
function toLocalParts(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`,
  };
}

async function main() {
  const db = new Database(DB_PATH);
  let rows = db.prepare(`
    SELECT hash, name, url, date as existing_date
    FROM events
    WHERE (start_time IS NULL OR start_time = '')
      AND url IS NOT NULL AND url != ''
    ORDER BY date DESC
  `).all();
  if (LIMIT) rows = rows.slice(0, LIMIT);
  console.log(`Found ${rows.length} all-day events with URL${DRY_RUN ? " (DRY RUN — no writes)" : ""}`);
  console.log();

  let updated = 0, noData = 0, fetchFail = 0, parseFail = 0;
  const bySource = { "ld+json": 0, luma: 0, og: 0 };

  for (const ev of rows) {
    const tag = `${ev.url.length > 55 ? ev.url.slice(0, 52) + "..." : ev.url.padEnd(55)}`;
    process.stdout.write(`  ${tag}  `);
    const html = await fetchPage(ev.url);
    if (!html) { console.log("✗ fetch fail"); fetchFail++; continue; }
    const data = extractEventTimes(html);
    if (!data) { console.log("· no structured data"); noData++; continue; }
    const start = toLocalParts(data.startDate);
    if (!start) { console.log("✗ unparseable start"); parseFail++; continue; }
    const end = data.endDate ? toLocalParts(data.endDate) : null;

    // Same-day → end_time set, end_date null. Multi-day → end_date set, end_time null.
    const sameDay = end && end.date === start.date;
    const newDate = start.date;
    const newStart = start.time;
    const newEndTime = sameDay ? end.time : null;
    const newEndDate = end && !sameDay ? end.date : null;

    if (!DRY_RUN) {
      db.prepare(`
        UPDATE events
        SET date = ?, start_time = ?, end_time = ?, end_date = ?
        WHERE hash = ?
      `).run(newDate, newStart, newEndTime, newEndDate, ev.hash);
    }

    const dateChanged = newDate !== ev.existing_date ? ` (date ${ev.existing_date}→${newDate})` : "";
    console.log(`✓ ${newStart}${newEndTime ? "–" + newEndTime : ""} [${data.source}]${dateChanged}`);
    updated++;
    bySource[data.source]++;
  }

  console.log();
  console.log(`updated:    ${updated}  (ld+json:${bySource["ld+json"]} luma:${bySource.luma} og:${bySource.og})`);
  console.log(`no data:    ${noData}  (page has no JSON-LD / OG / embedded state)`);
  console.log(`fetch fail: ${fetchFail}`);
  console.log(`parse fail: ${parseFail}`);
  db.close();
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
