import { ExtractedEvent } from "./extractor";
import { EventStore, StoredEvent } from "./store";
import { generateContentWithFallback } from "./gemini-client";

// Gemini calls flow through gemini-client.ts which handles primary→fallback
// routing on 429 and retry-with-backoff for the (rare) both-rate-limited case.
async function rateLimitedGemini(prompt: string): Promise<string> {
  const result = await generateContentWithFallback(prompt);
  return result.response.text();
}

/**
 * Extract structured event data from a page BEFORE stripping scripts.
 * SPA event sites (Luma, Partiful, Eventbrite, etc.) render times in JavaScript
 * — the times never appear in the visible text our htmlToText emits. We mine
 * them from JSON-LD Event blocks, Open Graph event meta tags, and the embedded
 * Next.js __NEXT_DATA__ payload (where Luma keeps start_at/end_at), then
 * prepend a "[STRUCTURED EVENT DATA]" block so Gemini has the canonical times.
 *
 * Without this, ~18% of events (every Luma/SPA URL) silently saved as full-day.
 */
function extractStructuredEventData(html: string): string {
  const fields = new Map<string, string>();

  // 1. JSON-LD Event schema (Schema.org standard)
  const ldBlocks = html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of ldBlocks) {
    try {
      const data = JSON.parse(m[1].trim());
      const events = Array.isArray(data) ? data : [data];
      for (const node of events) {
        const t = node && (node["@type"] || node["type"]);
        if (t === "Event" || (Array.isArray(t) && t.includes("Event"))) {
          if (node.startDate && !fields.has("startDate")) fields.set("startDate", String(node.startDate));
          if (node.endDate && !fields.has("endDate")) fields.set("endDate", String(node.endDate));
          if (node.name && !fields.has("ldName")) fields.set("ldName", String(node.name));
          if (node.location?.name && !fields.has("ldLocation")) fields.set("ldLocation", String(node.location.name));
        }
      }
    } catch { /* malformed JSON-LD — skip */ }
  }

  // 2. Open Graph event meta (Facebook Events, some custom event pages)
  const ogMatches = html.matchAll(/<meta\s+[^>]*?(?:property|name)=["'](event:[^"']+|og:start_time|og:end_time)["'][^>]*?content=["']([^"']+)["']/gi);
  for (const m of ogMatches) {
    if (!fields.has(m[1])) fields.set(m[1], m[2]);
  }

  // 3. Luma-style embedded state — start_at/end_at fields in any <script>
  //    The fields appear multiple times (initial state + props); first ISO occurrence wins.
  const lumaStart = html.match(/"start_at"\s*:\s*"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[^"]*)"/);
  const lumaEnd = html.match(/"end_at"\s*:\s*"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[^"]*)"/);
  const lumaTz = html.match(/"timezone"\s*:\s*"([A-Za-z_]+\/[A-Za-z_]+)"/);
  if (lumaStart && !fields.has("start_at")) fields.set("start_at", lumaStart[1]);
  if (lumaEnd && !fields.has("end_at")) fields.set("end_at", lumaEnd[1]);
  if (lumaTz && !fields.has("timezone")) fields.set("timezone", lumaTz[1]);

  if (fields.size === 0) return "";
  const lines = ["[STRUCTURED EVENT DATA]"];
  for (const [k, v] of fields) lines.push(`${k}: ${v}`);
  lines.push("[END STRUCTURED DATA]", "");
  return lines.join("\n");
}

/** Strip HTML tags and extract readable text from a page. */
function htmlToText(html: string): string {
  // Mine structured data from scripts/meta BEFORE we strip them.
  const structured = extractStructuredEventData(html);

  const visible = html
    // Remove script/style blocks
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    // Replace common block elements with newlines
    .replace(/<\/(p|div|h[1-6]|li|tr|br\s*\/?)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    // Strip remaining tags
    .replace(/<[^>]+>/g, " ")
    // Decode common HTML entities
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    // Collapse whitespace
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n/g, "\n")
    .trim();

  return structured + visible;
}

/** Block requests to private/internal IPs to prevent SSRF. */
function isSafeUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") return false;
    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(hostname)) return false;
    if (hostname.endsWith(".internal") || hostname.endsWith(".local")) return false;
    return true;
  } catch { return false; }
}

/** Fetch a URL with timeout and return its text content. */
export async function fetchPageText(url: string, _redirectDepth: number = 0): Promise<string | null> {
  const MAX_REDIRECTS = 5;
  if (_redirectDepth > MAX_REDIRECTS) {
    console.log(`[verifier] Too many redirects (>${MAX_REDIRECTS}) for ${url}`);
    return null;
  }

  if (!isSafeUrl(url)) {
    console.log(`[verifier] Blocked unsafe URL: ${url}`);
    return null;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "manual",
    });

    // Handle redirects manually to validate destination against SSRF blocklist
    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timeout);
      const location = res.headers.get("location");
      if (!location) return null;
      const redirectUrl = new URL(location, url).toString();
      if (!isSafeUrl(redirectUrl)) {
        console.log(`[verifier] Blocked redirect to unsafe URL: ${redirectUrl}`);
        return null;
      }
      return fetchPageText(redirectUrl, _redirectDepth + 1);
    }

    if (!res.ok) {
      clearTimeout(timeout);
      console.log(`[verifier] HTTP ${res.status} for ${url}`);
      return null;
    }

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("text/html") && !contentType.includes("text/plain") && !contentType.includes("application/xhtml")) {
      clearTimeout(timeout);
      console.log(`[verifier] Non-HTML content type for ${url}: ${contentType}`);
      return null;
    }

    const html = await res.text();
    clearTimeout(timeout);
    const text = htmlToText(html);

    // Truncate to ~8000 chars to keep API call small but capture enough content
    return text.slice(0, 8000);
  } catch (err: any) {
    if (err?.name === "AbortError") {
      console.log(`[verifier] Timeout fetching ${url}`);
    } else {
      console.log(`[verifier] Failed to fetch ${url}: ${err?.message || err}`);
    }
    return null;
  }
}

interface VerifiedFields {
  date: string;
  startTime: string | null;
  endTime: string | null;
  endDate: string | null;
  location: string | null;
  name: string | null; // only set if page has a clearly better name
}

/** Ask Gemini to verify/correct event date from page content. */
async function verifyFromPage(
  event: ExtractedEvent,
  pageText: string
): Promise<VerifiedFields | null> {
  const today = new Date().toISOString().split("T")[0];

  const prompt = `You are verifying event details by comparing a WhatsApp-extracted event against its actual event page.

Today's date is ${today}.

EXTRACTED EVENT (from WhatsApp message):
- Name: ${event.name}
- Date: ${event.date}
- Start time: ${event.startTime || "unknown"}
- End time: ${event.endTime || "unknown"}
- End date: ${event.endDate || "same day"}
- Location: ${event.location || "unknown"}

PAGE CONTENT (from ${event.url}):
${pageText}

TASK: Extract the CORRECT event details from the page content. The page is usually authoritative but may contain typos — cross-check.

RULES:
1. If the page clearly shows a different date than the extracted event, use the page's date.
2. If the page shows times that differ, use the page's times.
3. If the page has a more specific or correct location, use it.
4. If the page has a better/official event name, provide it.
5. For relative dates on the page, resolve to YYYY-MM-DD based on today (${today}).
6. If the page doesn't contain clear event info (maybe it's a generic landing page), return the original values unchanged.
7. All dates must be YYYY-MM-DD format. All times must be HH:MM in 24-hour format.
8. DATE INTEGRITY: when the page mentions both a day-of-the-week ("Tuesday") and a calendar date ("June 12th"), verify they match for the relevant year. Pages sometimes have a typo in one of the two. If the WhatsApp-extracted date matches the day-of-the-week mentioned on the page (or vice versa) but the calendar date does not, the date is likely the typo — prefer the value that is internally consistent. If unresolvable, leave date unchanged ("changed": false).
9. STRUCTURED DATA: when the page content begins with a "[STRUCTURED EVENT DATA]" block (extracted from JSON-LD, Open Graph, or embedded SPA state), treat those fields as authoritative for date/time/location. Convert ISO 8601 datetimes to YYYY-MM-DD + HH:MM and to the page's local timezone (or America/New_York if no timezone given). Set "changed": true whenever the structured data contributes a date, startTime, endTime, endDate, or location that wasn't present in the WhatsApp extraction — even if the WhatsApp date is unchanged.

Respond with ONLY a JSON object (no markdown):
{
  "date": "YYYY-MM-DD",
  "startTime": "HH:MM" or null,
  "endTime": "HH:MM" or null,
  "endDate": "YYYY-MM-DD" or null,
  "location": "venue/address" or null,
  "name": "corrected name" or null,
  "changed": true/false
}

Set "changed" to true ONLY if you found different information on the page. If the original extraction was already correct, set "changed" to false and return the original values.

JSON:`;

  try {
    const text = await rateLimitedGemini(prompt);

    let jsonStr = text.trim();
    if (jsonStr.startsWith("```")) {
      jsonStr = jsonStr.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "");
    }

    const parsed = JSON.parse(jsonStr);

    if (!parsed.changed) return null; // No corrections needed

    return {
      date: parsed.date || event.date,
      startTime: parsed.startTime ?? event.startTime,
      endTime: parsed.endTime ?? event.endTime,
      endDate: parsed.endDate ?? event.endDate,
      location: parsed.location ?? event.location,
      name: parsed.name || null,
    };
  } catch (err: any) {
    console.log(`[verifier] Gemini verification failed for "${event.name}": ${err?.message || err}`);
    return null;
  }
}

/**
 * Verify event dates by fetching their URLs and cross-checking with page content.
 * Only processes events that have a URL. Returns the same array with corrected dates.
 */
export async function verifyEventDates(events: ExtractedEvent[]): Promise<ExtractedEvent[]> {
  const withUrl = events.filter((e) => e.url);
  const withoutUrl = events.filter((e) => !e.url);

  if (withUrl.length === 0) return events;

  console.log(`[verifier] Verifying ${withUrl.length} event(s) with URLs...`);

  const concurrency = 5;
  const verified: ExtractedEvent[] = new Array(withUrl.length);
  let cursor = 0;

  async function worker() {
    while (cursor < withUrl.length) {
      const idx = cursor++;
      const event = withUrl[idx];
      const pageText = await fetchPageText(event.url!);
      if (!pageText) {
        console.log(`[verifier] No page content for "${event.name}", keeping original date.`);
        verified[idx] = event;
        continue;
      }

      const corrections = await verifyFromPage(event, pageText);
      if (!corrections) {
        console.log(`[verifier] "${event.name}" on ${event.date} — confirmed correct.`);
        verified[idx] = event;
        continue;
      }

      const updated = { ...event };
      if (corrections.date !== event.date) console.log(`[verifier] "${event.name}" date corrected: ${event.date} → ${corrections.date}`);
      if (corrections.startTime !== event.startTime) console.log(`[verifier] "${event.name}" start time corrected: ${event.startTime} → ${corrections.startTime}`);
      if (corrections.location && corrections.location !== event.location) console.log(`[verifier] "${event.name}" location corrected: ${event.location} → ${corrections.location}`);
      if (corrections.name) { console.log(`[verifier] "${event.name}" name corrected to "${corrections.name}"`); updated.name = corrections.name; }

      updated.date = corrections.date;
      updated.startTime = corrections.startTime;
      updated.endTime = corrections.endTime;
      updated.endDate = corrections.endDate;
      if (corrections.location) updated.location = corrections.location;
      verified[idx] = updated;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, withUrl.length) }, () => worker()));

  return [...verified, ...withoutUrl];
}

// ── Bulk verification of stored events ──

export interface VerifyProgress {
  active: boolean;
  phase: "idle" | "running" | "done" | "error";
  total: number;
  checked: number;
  updated: number;
  deleted: number;
  currentEvent?: string;
  errorMessage?: string;
}

/** Verify a stored event using its source text (when no URL or URL failed). */
async function verifyFromSourceText(
  event: StoredEvent
): Promise<{ action: "keep" | "update" | "delete"; fields?: Partial<{ name: string; date: string; startTime: string | null; endTime: string | null; endDate: string | null; location: string | null }> } | null> {
  if (!event.sourceText || event.sourceText.trim().length < 20) return null;

  const today = new Date().toISOString().split("T")[0];
  const prompt = `You are verifying event details extracted from a WhatsApp message.

Today's date is ${today}.

EXTRACTED EVENT:
- Name: ${event.name}
- Date: ${event.date}
- Start time: ${event.startTime || "unknown"}
- End time: ${event.endTime || "unknown"}
- End date: ${event.endDate || "same day"}
- Location: ${event.location || "unknown"}
- Category: ${event.category}

RAW SOURCE MESSAGE:
${event.sourceText.slice(0, 4000)}

TASK: Re-read the raw source message carefully and verify the extracted date, time, AND location.

RULES:
1. The source text is the ground truth. If it mentions a specific date/time that differs from the extracted fields, use the source's date/time.
2. For relative dates like "this Saturday" or "next Friday", resolve them relative to today (${today}).
3. If the source text is ambiguous or doesn't clearly specify a date, return the original values unchanged.
4. All dates must be YYYY-MM-DD. All times must be HH:MM in 24-hour format.
5. IMPORTANT: Determine if this event is in the New York City metro area (NYC, all five boroughs, Northern NJ, Westchester, Long Island). Set "isNYCArea" accordingly. Online/virtual/Zoom events count as NYC area (set true).

Respond with ONLY a JSON object (no markdown):
{
  "date": "YYYY-MM-DD",
  "startTime": "HH:MM" or null,
  "endTime": "HH:MM" or null,
  "endDate": "YYYY-MM-DD" or null,
  "changed": true/false,
  "isNYCArea": true/false
}

JSON:`;

  try {
    const text = await rateLimitedGemini(prompt);
    let jsonStr = text.trim();
    if (jsonStr.startsWith("```")) {
      jsonStr = jsonStr.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "");
    }

    const parsed = JSON.parse(jsonStr);

    // Not in NYC area — delete
    if (parsed.isNYCArea === false) {
      return { action: "delete" };
    }

    if (!parsed.changed) return null;

    return {
      action: "update",
      fields: {
        date: parsed.date || event.date,
        startTime: parsed.startTime ?? event.startTime,
        endTime: parsed.endTime ?? event.endTime,
        endDate: parsed.endDate ?? event.endDate,
      },
    };
  } catch (err: any) {
    console.log(`[verify-all] Source text verification failed for "${event.name}": ${err?.message || err}`);
    return null;
  }
}

/** Verify a stored event using its URL. Returns action: keep, update, or delete. */
async function verifyStoredEventUrl(
  event: StoredEvent
): Promise<{ action: "keep" | "update" | "delete"; fields?: Partial<{ name: string; date: string; startTime: string | null; endTime: string | null; endDate: string | null; location: string | null }> }> {
  const pageText = await fetchPageText(event.url!);

  // URL is broken/invalid — mark for deletion
  if (!pageText) {
    return { action: "delete" };
  }

  // URL returned content — ask Gemini to verify
  const today = new Date().toISOString().split("T")[0];
  const prompt = `You are verifying an event by checking its event page.

Today's date is ${today}.

STORED EVENT:
- Name: ${event.name}
- Date: ${event.date}
- Start time: ${event.startTime || "unknown"}
- End time: ${event.endTime || "unknown"}
- End date: ${event.endDate || "same day"}
- Location: ${event.location || "unknown"}
- Category: ${event.category}

PAGE CONTENT (from ${event.url}):
${pageText}

TASK: Determine if this page contains actual event information, and if so, verify the date/time/location.

Respond with ONLY a JSON object (no markdown):
{
  "hasEventInfo": true/false,
  "isNYCArea": true/false,
  "date": "YYYY-MM-DD",
  "startTime": "HH:MM" or null,
  "endTime": "HH:MM" or null,
  "endDate": "YYYY-MM-DD" or null,
  "location": "venue/address" or null,
  "name": "corrected name" or null,
  "changed": true/false
}

RULES:
1. Set "hasEventInfo" to false if the page is a generic landing page, login page, 404, or doesn't contain specific event details (date, time, description). In that case, other fields don't matter.
2. Set "hasEventInfo" to true if the page clearly describes an event with a specific date.
3. Set "changed" to true only if you found DIFFERENT information than what's stored.
4. For relative dates, resolve to YYYY-MM-DD based on today (${today}).
5. All dates YYYY-MM-DD, all times HH:MM 24-hour format.
6. IMPORTANT: Set "isNYCArea" to true if the event is in the New York City metro area (NYC, all five boroughs, Northern NJ, Westchester, Long Island) OR if it's an online/virtual/Zoom event. Set false if the event is clearly in another city (LA, SF, Chicago, London, etc.).

JSON:`;

  try {
    const text = await rateLimitedGemini(prompt);
    let jsonStr = text.trim();
    if (jsonStr.startsWith("```")) {
      jsonStr = jsonStr.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "");
    }

    const parsed = JSON.parse(jsonStr);

    // Page doesn't have event info — delete the event
    if (!parsed.hasEventInfo) {
      return { action: "delete" };
    }

    // Event is not in NYC area — delete
    if (parsed.isNYCArea === false) {
      return { action: "delete" };
    }

    // Page has event info but nothing changed
    if (!parsed.changed) {
      return { action: "keep" };
    }

    // Page has corrections
    return {
      action: "update",
      fields: {
        date: parsed.date || event.date,
        startTime: parsed.startTime ?? event.startTime,
        endTime: parsed.endTime ?? event.endTime,
        endDate: parsed.endDate ?? event.endDate,
        location: parsed.location ?? event.location,
        name: parsed.name || undefined,
      },
    };
  } catch (err: any) {
    console.log(`[verify-all] URL verification failed for "${event.name}": ${err?.message || err}`);
    return { action: "keep" }; // On error, don't delete
  }
}

/** Normalize an event name for comparison: lowercase, strip punctuation, collapse whitespace. */
function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Compute word-level Jaccard similarity between two names (0–1). Only considers words with 3+ chars. */
function nameSimilarity(a: string, b: string): number {
  const na = normalizeName(a);
  const nb = normalizeName(b);

  // Exact match after normalization
  if (na === nb) return 1;

  // One contains the other
  if (na.includes(nb) || nb.includes(na)) return 0.9;

  const wordsA = new Set(na.split(" ").filter((w) => w.length >= 3));
  const wordsB = new Set(nb.split(" ").filter((w) => w.length >= 3));

  if (wordsA.size === 0 && wordsB.size === 0) return 1;
  if (wordsA.size === 0 || wordsB.size === 0) return 0;

  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection++;
  }
  const union = new Set([...wordsA, ...wordsB]).size;
  return intersection / union;
}

/** Score an event for "keeper" priority — higher score = more info = better to keep. */
function eventQuality(event: StoredEvent): number {
  let score = 0;
  if (event.url) score += 3;
  if (event.location) score += 2;
  if (event.description && event.description.length > 50) score += 2;
  if (event.startTime) score += 1;
  if (event.endTime) score += 1;
  return score;
}

export interface DedupProgress {
  active: boolean;
  phase: "idle" | "running" | "done";
  total: number;
  checked: number;
  deleted: number;
  currentEvent?: string;
}

/** Use Gemini AI to identify duplicate events within a group. Returns arrays of duplicate indices. */
async function findDuplicatesAI(events: StoredEvent[]): Promise<number[][]> {
  const names = events.map((e, i) => `${i}: ${e.name}${e.location ? " @ " + e.location : ""}`).join("\n");
  const prompt = `You are a duplicate event detector. Given this numbered list of events happening on the same or adjacent dates, identify which ones are duplicates (same event listed multiple times with slightly different names or formatting).

Events:
${names}

Return ONLY a JSON array of arrays, where each inner array contains the indices of events that are duplicates of each other. Only include groups with 2+ events. If no duplicates found, return [].

Example: [[0, 3], [1, 5, 7]] means events 0&3 are duplicates, and events 1,5,7 are duplicates.

JSON:`;

  try {
    const text = await rateLimitedGemini(prompt);
    const cleaned = text.replace(/```json\s*/g, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed.filter((g: any) => Array.isArray(g) && g.length >= 2);
  } catch (err: any) {
    console.log(`[dedup-ai] Gemini parse error: ${err?.message || err}`);
  }
  return [];
}

/** AI-powered deduplication: uses Gemini to semantically identify duplicate events. */
export async function deduplicateEvents(store: EventStore, progress: DedupProgress): Promise<number> {
  const events = store.getAllEvents();
  progress.total = events.length;
  progress.checked = 0;
  progress.deleted = 0;
  progress.phase = "running";
  progress.active = true;

  console.log(`[dedup-ai] Scanning ${events.length} events for duplicates using Gemini AI...`);

  const deleted = new Set<string>();

  // Group events by date
  const byDate = new Map<string, StoredEvent[]>();
  for (const event of events) {
    if (!byDate.has(event.date)) byDate.set(event.date, []);
    byDate.get(event.date)!.push(event);
  }

  // Process same-date groups with AI
  for (const [date, group] of byDate) {
    if (group.length < 2) {
      progress.checked += group.length;
      continue;
    }
    progress.currentEvent = `Analyzing ${group.length} events on ${date}...`;

    const dupGroups = await findDuplicatesAI(group);
    for (const indices of dupGroups) {
      const candidates = indices.map(i => group[i]).filter(e => e && !deleted.has(e.hash));
      if (candidates.length < 2) continue;

      // Keep the highest quality event, delete the rest
      candidates.sort((a, b) => eventQuality(b) - eventQuality(a));
      const keeper = candidates[0];
      for (let k = 1; k < candidates.length; k++) {
        const dup = candidates[k];
        store.deleteEvent(dup.hash);
        deleted.add(dup.hash);
        progress.deleted++;
        console.log(`[dedup-ai] Deleted "${dup.name}" (${dup.date}) — duplicate of "${keeper.name}"`);
      }
    }
    progress.checked += group.length;
  }

  // Also check adjacent dates
  const sortedDates = [...byDate.keys()].sort();
  for (let d = 0; d < sortedDates.length - 1; d++) {
    const date1 = sortedDates[d];
    const date2 = sortedDates[d + 1];
    const diffMs = new Date(date2).getTime() - new Date(date1).getTime();
    if (diffMs > 86400000) continue;

    const group1 = (byDate.get(date1) || []).filter(e => !deleted.has(e.hash));
    const group2 = (byDate.get(date2) || []).filter(e => !deleted.has(e.hash));
    if (group1.length === 0 || group2.length === 0) continue;

    const combined = [...group1, ...group2];
    if (combined.length < 2) continue;

    progress.currentEvent = `Comparing ${date1} vs ${date2}...`;
    const dupGroups = await findDuplicatesAI(combined);
    for (const indices of dupGroups) {
      const candidates = indices.map(i => combined[i]).filter(e => e && !deleted.has(e.hash));
      if (candidates.length < 2) continue;

      candidates.sort((a, b) => eventQuality(b) - eventQuality(a));
      const keeper = candidates[0];
      for (let k = 1; k < candidates.length; k++) {
        const dup = candidates[k];
        store.deleteEvent(dup.hash);
        deleted.add(dup.hash);
        progress.deleted++;
        console.log(`[dedup-ai] Deleted "${dup.name}" (${dup.date}) — duplicate of "${keeper.name}" (${keeper.date})`);
      }
    }
  }

  console.log(`[dedup-ai] Done! Scanned ${events.length} events, removed ${deleted.size} duplicates.`);
  progress.phase = "done";
  progress.active = false;
  progress.currentEvent = undefined;

  return deleted.size;
}

/** AI-powered semantic search: uses Gemini to find events matching a query. */
export async function searchEventsAI(store: EventStore, query: string): Promise<Array<{ hash: string; score: number }>> {
  const events = store.getAllEvents();
  const today = new Date().toISOString().slice(0, 10);
  // Only search future events
  const futureEvents = events.filter(e => (e.endDate || e.date) >= today);
  if (futureEvents.length === 0) return [];

  // Build compact event list for Gemini
  const eventList = futureEvents.map((e, i) =>
    `${i}: ${e.name}${e.location ? " @ " + e.location : ""}${e.category ? " [" + e.category + "]" : ""}`
  ).join("\n");

  const prompt = `You are an event search engine. A user is searching for: "${query}"

Here are the available events:
${eventList}

Return ONLY a JSON array of objects with "index" (event number) and "score" (0-100, how relevant the event is to the search query). Only include events with score > 20. Sort by score descending. Max 20 results.

Consider semantic meaning — e.g. "healing" matches sound baths, reiki, meditation. "Dance" matches ecstatic dance, movement, groove. "Art" matches gallery, exhibition, painting.

JSON:`;

  try {
    const text = await rateLimitedGemini(prompt);
    const cleaned = text.replace(/```json\s*/g, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((r: any) => typeof r.index === "number" && typeof r.score === "number" && futureEvents[r.index])
        .map((r: any) => ({ hash: futureEvents[r.index].hash, score: r.score }));
    }
  } catch (err: any) {
    console.log(`[search-ai] Gemini parse error: ${err?.message || err}`);
  }
  return [];
}

/** Check if an event is likely in the NYC area based on its location string. */
function isLikelyOnline(event: StoredEvent): boolean {
  const cat = event.category?.toLowerCase() || "";
  if (cat === "online") return true;
  const loc = (event.location || "").toLowerCase();
  return /\b(zoom|online|virtual|remote|webinar|livestream|live stream)\b/.test(loc);
}

/** For events with no URL and insufficient source text, ask Gemini about location. */
async function checkLocationNYC(event: StoredEvent): Promise<boolean> {
  if (isLikelyOnline(event)) return true;

  const prompt = `Is this event in the New York City metro area (NYC five boroughs, Northern NJ, Westchester, Long Island)?

Event: ${event.name}
Location: ${event.location || "unknown"}
Source group: ${event.sourceChat || "unknown"}
Description: ${(event.description || "").slice(0, 500)}

Answer with ONLY "yes" or "no".`;

  try {
    const text = await rateLimitedGemini(prompt);
    return text.trim().toLowerCase().startsWith("yes");
  } catch {
    return true; // On error, keep the event
  }
}

/**
 * Verify ALL stored events. Events with URLs get URL-checked (broken → deleted).
 * Events without URLs get source-text-checked. Non-NYC events are deleted.
 * Updates the database directly.
 */
export async function verifyAllStoredEvents(
  store: EventStore,
  progress: VerifyProgress
): Promise<void> {
  const events = store.getAllEvents();
  progress.total = events.length;
  progress.checked = 0;
  progress.updated = 0;
  progress.deleted = 0;
  progress.phase = "running";
  progress.active = true;

  console.log(`[verify-all] Starting verification of ${events.length} events...`);

  // Worker pool — concurrency can be higher with Gemini's rate limits
  const concurrency = 3;
  let cursor = 0;

  async function processEvent(event: StoredEvent) {
    progress.currentEvent = event.name;
    try {
      if (event.url) {
        const result = await verifyStoredEventUrl(event);

        if (result.action === "delete") {
          store.deleteEvent(event.hash);
          progress.deleted++;
          console.log(`[verify-all] DELETED "${event.name}" — URL invalid, no event info, or not in NYC`);
        } else if (result.action === "update" && result.fields) {
          store.updateEvent(event.hash, result.fields);
          progress.updated++;
          const changes = Object.entries(result.fields)
            .filter(([k, v]) => v !== (event as any)[k])
            .map(([k, v]) => `${k}: ${(event as any)[k]} → ${v}`)
            .join(", ");
          console.log(`[verify-all] UPDATED "${event.name}" — ${changes}`);
        } else {
          console.log(`[verify-all] OK "${event.name}" on ${event.date}`);
        }
      } else {
        const result = await verifyFromSourceText(event);
        if (result && result.action === "delete") {
          store.deleteEvent(event.hash);
          progress.deleted++;
          console.log(`[verify-all] DELETED "${event.name}" — not in NYC area`);
        } else if (result && result.action === "update" && result.fields) {
          store.updateEvent(event.hash, result.fields);
          progress.updated++;
          const changes = Object.entries(result.fields)
            .filter(([k, v]) => v !== (event as any)[k])
            .map(([k, v]) => `${k}: ${(event as any)[k]} → ${v}`)
            .join(", ");
          console.log(`[verify-all] UPDATED "${event.name}" (from source text) — ${changes}`);
        } else if (!result) {
          const inNYC = await checkLocationNYC(event);
          if (!inNYC) {
            store.deleteEvent(event.hash);
            progress.deleted++;
            console.log(`[verify-all] DELETED "${event.name}" — location "${event.location}" not in NYC area`);
          } else {
            console.log(`[verify-all] OK "${event.name}" on ${event.date} (no URL, location confirmed NYC)`);
          }
        } else {
          console.log(`[verify-all] OK "${event.name}" on ${event.date} (source text confirmed)`);
        }
      }
    } catch (err: any) {
      console.error(`[verify-all] Error verifying "${event.name}": ${err?.message || err}`);
    }

    progress.checked++;
  }

  async function worker() {
    while (cursor < events.length) {
      const idx = cursor++;
      await processEvent(events[idx]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, events.length) }, () => worker()));

  console.log(`[verify-all] Done! Checked ${progress.checked}, updated ${progress.updated}, deleted ${progress.deleted}.`);
  progress.phase = "done";
  progress.active = false;
  progress.currentEvent = undefined;
}
