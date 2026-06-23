import Database from "better-sqlite3";
import crypto from "crypto";
import { config } from "./config";
import { BaseStore } from "./utils/base-store";
import {
  airtableCreate,
  airtableUpdate,
  airtableDelete,
  toAirtableFields,
  AirtableEventFields,
} from "./airtable";

/** Treat empty strings as missing for the purpose of "did we already have this?". */
function hasValue(v: any): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim().length > 0;
  return true;
}

/**
 * Compare an existing event with new fields and return only the fields that
 * should be written back. Fills in empty values and prefers strictly longer
 * descriptions; everything else is kept as-is. Used by saveEvent when a
 * duplicate (same name + date) is detected — instead of inserting a
 * second row we patch the original.
 */
function mergeEventFields(existing: any, incoming: {
  startTime?: string | null; endTime?: string | null; endDate?: string | null;
  location?: string | null; description?: string | null; url?: string | null;
}): {
  startTime?: string | null; endTime?: string | null; endDate?: string | null;
  location?: string | null; url?: string | null; description?: string | null;
} {
  const out: any = {};
  if (!hasValue(existing.startTime) && hasValue(incoming.startTime)) out.startTime = incoming.startTime;
  if (!hasValue(existing.endTime) && hasValue(incoming.endTime)) out.endTime = incoming.endTime;
  if (!hasValue(existing.endDate) && hasValue(incoming.endDate)) out.endDate = incoming.endDate;
  if (!hasValue(existing.location) && hasValue(incoming.location)) out.location = incoming.location;
  if (!hasValue(existing.url) && hasValue(incoming.url)) out.url = incoming.url;
  // Prefer a longer description as "more complete" (heuristic; LLM
  // sometimes returns a one-liner the first time, then a fuller blurb
  // when a second message provides more context).
  const existingDesc = String(existing.description || "");
  const incomingDesc = String(incoming.description || "");
  if (incomingDesc.length > existingDesc.length + 20) out.description = incomingDesc;
  return out;
}

export interface StoredEvent {
  hash: string;
  name: string;
  date: string;
  startTime: string | null;
  endTime: string | null;
  endDate: string | null;
  location: string | null;
  description: string;
  url: string | null;
  category: string;
  sourceChat: string;
  sourceText: string;
  favorited: boolean;
  createdAt: string;
  airtableRecordId?: string | null;
}

export interface GroupStats {
  chatName: string;
  messageCount: number;
  eventCount: number;
  ratio: number;
  lastActive: string | null;
  topCategories: string[];
}

export class EventStore extends BaseStore {
  // Pre-prepared statements for hot paths
  declare private stmts: {
    isMessageProcessed: Database.Statement;
    markMessageProcessed: Database.Statement;
    isEventDuplicate: Database.Statement;
    saveEvent: Database.Statement;
    deleteEvent: Database.Statement;
    getAirtableId: Database.Statement;
    setAirtableId: Database.Statement;
    toggleFavorite: Database.Statement;
    getFavorited: Database.Statement;
  };

  constructor() {
    super();
    this.prepareStatements();
  }

  protected initTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS processed_messages (
        message_id TEXT PRIMARY KEY,
        chat_name TEXT NOT NULL,
        body TEXT DEFAULT '',
        timestamp INTEGER NOT NULL,
        processed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS events (
        hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        date TEXT NOT NULL,
        start_time TEXT,
        end_time TEXT,
        end_date TEXT,
        location TEXT,
        description TEXT DEFAULT '',
        url TEXT,
        category TEXT NOT NULL,
        source_chat TEXT,
        source_message_id TEXT,
        source_text TEXT DEFAULT '',
        favorited INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blocked_groups (
        chat_name TEXT PRIMARY KEY,
        blocked_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Per-tenant block list (soft block — events still extracted, just hidden
    // from the tenant's UI). Distinct from blocked_groups, which is the global
    // hard block applied at ingestion to save Gemini quota on junk groups.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenant_blocked_groups (
        tenant_id TEXT NOT NULL,
        chat_name TEXT NOT NULL,
        blocked_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (tenant_id, chat_name)
      );
    `);

    // Curated event registry — maps an external curator (e.g., the Dear Crisis
    // Luma calendar) to canonical URLs. When an event in `events` has a URL
    // matching a row here, the API tags it as curated so the frontend can
    // render a highlight (pigeon glow). Populated by scripts/fetch-curated-luma.cjs
    // and refreshed periodically. Many-to-many: one event can be curated by
    // multiple sources.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS curated_events (
        source TEXT NOT NULL,
        luma_event_id TEXT,
        url TEXT NOT NULL,
        name TEXT,
        starts_at TEXT,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (source, url)
      );
    `);

    // Migrate: add body column if missing (existing DBs)
    try { this.db.exec("ALTER TABLE processed_messages ADD COLUMN body TEXT DEFAULT ''"); } catch {}
    // Migrate: add source_text column if missing
    try { this.db.exec("ALTER TABLE events ADD COLUMN source_text TEXT DEFAULT ''"); } catch {}
    // Migrate: add airtable_record_id column if missing
    try { this.db.exec("ALTER TABLE events ADD COLUMN airtable_record_id TEXT"); } catch {}

    // Add indexes for common query patterns
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_events_date ON events(date);
      CREATE INDEX IF NOT EXISTS idx_events_category ON events(category);
      CREATE INDEX IF NOT EXISTS idx_events_source_chat ON events(source_chat);
      CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at);
      CREATE INDEX IF NOT EXISTS idx_processed_messages_timestamp ON processed_messages(timestamp);
      CREATE INDEX IF NOT EXISTS idx_tenant_blocked_groups_tenant ON tenant_blocked_groups(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_curated_events_url ON curated_events(url);
    `);

    // Seed tenant block lists with the current global blocks for both known
    // tenants, on first migration. Behaves identical to the global view at
    // launch; tenant admins can diverge from here. Idempotent — only inserts
    // for tenants that have no rows yet.
    const knownTenants = ["vonwong", "dearcrisis"];
    for (const t of knownTenants) {
      const has = this.db
        .prepare("SELECT 1 FROM tenant_blocked_groups WHERE tenant_id = ? LIMIT 1")
        .get(t);
      if (!has) {
        this.db
          .prepare(
            "INSERT OR IGNORE INTO tenant_blocked_groups (tenant_id, chat_name) " +
              "SELECT ?, chat_name FROM blocked_groups"
          )
          .run(t);
      }
    }
  }

  private prepareStatements() {
    this.stmts = {
      isMessageProcessed: this.db.prepare("SELECT 1 FROM processed_messages WHERE message_id = ?"),
      markMessageProcessed: this.db.prepare("INSERT OR IGNORE INTO processed_messages (message_id, chat_name, body, timestamp) VALUES (?, ?, ?, ?)"),
      isEventDuplicate: this.db.prepare("SELECT 1 FROM events WHERE hash = ?"),
      saveEvent: this.db.prepare(`INSERT OR IGNORE INTO events (hash, name, date, start_time, end_time, end_date, location, description, url, category, source_chat, source_message_id, source_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      deleteEvent: this.db.prepare("DELETE FROM events WHERE hash = ?"),
      getAirtableId: this.db.prepare("SELECT airtable_record_id FROM events WHERE hash = ?"),
      setAirtableId: this.db.prepare("UPDATE events SET airtable_record_id = ? WHERE hash = ?"),
      toggleFavorite: this.db.prepare("UPDATE events SET favorited = CASE WHEN favorited = 1 THEN 0 ELSE 1 END WHERE hash = ?"),
      getFavorited: this.db.prepare("SELECT favorited FROM events WHERE hash = ?"),
    };
  }

  isMessageProcessed(messageId: string): boolean {
    return !!this.stmts.isMessageProcessed.get(messageId);
  }

  markMessageProcessed(messageId: string, chatName: string, timestamp: number, body: string) {
    this.stmts.markMessageProcessed.run(messageId, chatName, body, timestamp);
  }

  /** Liveness stats for /api/status — distinguishes "system silent" from "no extractable events". */
  getLivenessStats(): {
    lastMessageProcessedAt: string | null;
    lastEventExtractedAt: string | null;
    messagesProcessedLastHour: number;
  } {
    const m = this.db.prepare(`SELECT MAX(processed_at) as t FROM processed_messages`).get() as { t: string | null };
    const e = this.db.prepare(`SELECT MAX(created_at) as t FROM events`).get() as { t: string | null };
    const h = this.db.prepare(
      `SELECT COUNT(*) as c FROM processed_messages WHERE processed_at > datetime('now','-1 hour')`,
    ).get() as { c: number };
    return {
      lastMessageProcessedAt: m?.t ?? null,
      lastEventExtractedAt: e?.t ?? null,
      messagesProcessedLastHour: h?.c ?? 0,
    };
  }

  /**
   * Fragmentation counts for /api/status. Cached at 60s TTL so the
   * status endpoint stays cheap even when polled aggressively.
   *
   * - phoneDupPairs: contacts sharing a non-empty phone_normalized.
   *   These are HIGH-CONFIDENCE — same phone = same person almost always.
   * - nameDupPairs: contacts sharing a non-empty name. Lower confidence
   *   (two real people can share a name); useful as a soft signal.
   */
  private fragCache: { at: number; phoneDupPairs: number; nameDupPairs: number } | null = null;
  private static FRAG_TTL_MS = 60 * 1000;

  getFragmentationStats(): { phoneDupPairs: number; nameDupPairs: number } {
    const now = Date.now();
    if (this.fragCache && now - this.fragCache.at < EventStore.FRAG_TTL_MS) {
      return {
        phoneDupPairs: this.fragCache.phoneDupPairs,
        nameDupPairs: this.fragCache.nameDupPairs,
      };
    }
    let phoneDupPairs = 0;
    let nameDupPairs = 0;
    try {
      const p = this.db.prepare(`
        SELECT COUNT(*) as c FROM (
          SELECT phone_normalized FROM friends_contacts
           WHERE phone_normalized != '' AND COALESCE(hidden,0) = 0
           GROUP BY phone_normalized HAVING COUNT(*) > 1
        )
      `).get() as { c: number };
      phoneDupPairs = p?.c ?? 0;
      const n = this.db.prepare(`
        SELECT COUNT(*) as c FROM (
          SELECT name FROM friends_contacts
           WHERE name != '' AND COALESCE(hidden,0) = 0
           GROUP BY name HAVING COUNT(*) > 1
        )
      `).get() as { c: number };
      nameDupPairs = n?.c ?? 0;
    } catch {
      // best-effort
    }
    this.fragCache = { at: now, phoneDupPairs, nameDupPairs };
    return { phoneDupPairs, nameDupPairs };
  }

  static hashEvent(name: string, date: string, location: string): string {
    const normalized = `${name.toLowerCase().trim()}|${date.trim()}|${(location || "").toLowerCase().trim()}`;
    return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  }

  isEventDuplicate(name: string, date: string, location: string): boolean {
    const hash = EventStore.hashEvent(name, date, location);
    return !!this.stmts.isEventDuplicate.get(hash);
  }

  /** Find an existing event matching name (case-insensitive) + date. Used by
   *  saveEvent for fuzzy pre-insert dedup; location is intentionally ignored
   *  because the most common duplicate pattern is the same event posted twice
   *  with one mention missing the location. */
  findEventByNameDate(name: string, date: string): StoredEvent | null {
    const row = this.db
      .prepare("SELECT * FROM events WHERE lower(name) = lower(?) AND date = ? LIMIT 1")
      .get(name, date) as any;
    return row ? this.mapRow(row) : null;
  }

  saveEvent(
    name: string,
    date: string,
    startTime: string | null,
    endTime: string | null,
    endDate: string | null,
    location: string | null,
    description: string,
    url: string | null,
    category: string,
    sourceChat: string,
    sourceMessageId: string,
    sourceText: string
  ) {
    // QUALITY GATE: only accept events with a registration/info URL AND a
    // specific start time. Text-only "come to this thing tonight" mentions
    // are noisy and unverifiable — the calendar's value is in the linkable,
    // attendable events. Logged so the operator can audit what's being
    // dropped.
    const urlClean = (url || "").trim();
    if (!urlClean) {
      console.log(`[save] reject "${name}" on ${date} from "${sourceChat}" — no URL`);
      return;
    }
    if (!startTime || !startTime.trim()) {
      console.log(`[save] reject "${name}" on ${date} from "${sourceChat}" — no start time`);
      return;
    }

    // PRE-INSERT DEDUP: look for an existing event with the same name (case-
    // insensitive) on the same date. If found, MERGE the new event's
    // non-empty fields into it (only overwriting empty / shorter values).
    // Common cases this handles:
    //   - same event posted twice, second mention has a URL the first lacked
    //   - first mention had no location, second has the venue address
    //   - description is improved in a follow-up
    const existing = this.findEventByNameDate(name, date);
    if (existing) {
      const merged = mergeEventFields(existing, {
        startTime, endTime, endDate, location, description, url: urlClean,
      });
      if (Object.keys(merged).length > 0) {
        this.updateEvent(existing.hash, merged);
        console.log(`[save] merged update into "${existing.name}" on ${date} (fields: ${Object.keys(merged).join(", ")})`);
      } else {
        console.log(`[save] duplicate "${name}" on ${date} — no new info, skipping`);
      }
      return;
    }

    const hash = EventStore.hashEvent(name, date, location || "");
    const result = this.stmts.saveEvent.run(hash, name, date, startTime, endTime, endDate, location, description, urlClean, category, sourceChat, sourceMessageId, sourceText);

    // Fire-and-forget Airtable sync (only if a row was actually inserted)
    if (result.changes > 0) {
      const fields = toAirtableFields({
        hash, name, date, startTime, endTime, endDate, location,
        description, url: urlClean, category, sourceChat,
        favorited: false, createdAt: new Date().toISOString(),
      });
      airtableCreate(fields).then((recordId) => {
        if (recordId) {
          this.stmts.setAirtableId.run(recordId, hash);
        }
      }).catch(() => {});
    }
  }

  /** Update an event's fields by hash. Returns true if a row was updated. */
  updateEvent(hash: string, fields: {
    name?: string;
    date?: string;
    startTime?: string | null;
    endTime?: string | null;
    endDate?: string | null;
    location?: string | null;
    url?: string | null;
    description?: string | null;
  }): boolean {
    const sets: string[] = [];
    const values: any[] = [];
    if (fields.name !== undefined) { sets.push("name = ?"); values.push(fields.name); }
    if (fields.date !== undefined) { sets.push("date = ?"); values.push(fields.date); }
    if (fields.startTime !== undefined) { sets.push("start_time = ?"); values.push(fields.startTime); }
    if (fields.endTime !== undefined) { sets.push("end_time = ?"); values.push(fields.endTime); }
    if (fields.endDate !== undefined) { sets.push("end_date = ?"); values.push(fields.endDate); }
    if (fields.location !== undefined) { sets.push("location = ?"); values.push(fields.location); }
    if (fields.url !== undefined) { sets.push("url = ?"); values.push(fields.url); }
    if (fields.description !== undefined) { sets.push("description = ?"); values.push(fields.description); }
    if (sets.length === 0) return false;
    values.push(hash);
    const result = this.db
      .prepare(`UPDATE events SET ${sets.join(", ")} WHERE hash = ?`)
      .run(...values);

    // Fire-and-forget Airtable sync
    if (result.changes > 0) {
      const row = this.stmts.getAirtableId.get(hash) as any;
      if (row?.airtable_record_id) {
        const atFields: Partial<AirtableEventFields> = {};
        if (fields.name !== undefined) atFields.Name = fields.name;
        if (fields.date !== undefined) atFields["Start Date"] = fields.date;
        if (fields.startTime !== undefined) atFields["Start Time"] = fields.startTime;
        if (fields.endTime !== undefined) atFields["End Time"] = fields.endTime;
        if (fields.endDate !== undefined) atFields["End Date"] = fields.endDate;
        if (fields.location !== undefined) atFields.Location = fields.location;
        airtableUpdate(row.airtable_record_id, atFields).catch(() => {});
      }
    }

    return result.changes > 0;
  }

  deleteEvent(hash: string): boolean {
    // Look up Airtable record ID before deleting from SQLite
    const row = this.stmts.getAirtableId.get(hash) as any;
    const airtableRecordId = row?.airtable_record_id;

    const result = this.stmts.deleteEvent.run(hash);

    // Fire-and-forget Airtable delete
    if (result.changes > 0 && airtableRecordId) {
      airtableDelete(airtableRecordId).catch(() => {});
    }

    return result.changes > 0;
  }

  /** Get all future events (date >= today). */
  getFutureEvents(): StoredEvent[] {
    const today = new Date().toISOString().split("T")[0];
    const rows = this.db
      .prepare("SELECT * FROM events WHERE date >= ? OR end_date >= ? ORDER BY date ASC, start_time ASC")
      .all(today, today) as any[];
    return rows.map(this.mapRow);
  }

  getAllEvents(): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events ORDER BY date ASC, start_time ASC")
      .all() as any[];
    return rows.map(this.mapRow);
  }

  getEventByHash(hash: string): StoredEvent | null {
    const row = this.db
      .prepare("SELECT * FROM events WHERE hash = ?")
      .get(hash) as any;
    return row ? this.mapRow(row) : null;
  }

  getEventsByCategory(category: string): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE category = ? ORDER BY date ASC, start_time ASC")
      .all(category) as any[];
    return rows.map(this.mapRow);
  }

  getFavorites(): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE favorited = 1 ORDER BY date ASC, start_time ASC")
      .all() as any[];
    return rows.map(this.mapRow);
  }

  toggleFavorite(hash: string): boolean {
    this.stmts.toggleFavorite.run(hash);
    const row = this.stmts.getFavorited.get(hash) as any;
    return row ? !!row.favorited : false;
  }

  getRecentEvents(limit: number = 15): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events ORDER BY created_at DESC LIMIT ?")
      .all(limit) as any[];
    return rows.map(this.mapRow);
  }

  getEventsByGroup(chatName: string): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE source_chat = ? ORDER BY date ASC, start_time ASC")
      .all(chatName) as any[];
    return rows.map(this.mapRow);
  }

  blockGroup(chatName: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO blocked_groups (chat_name) VALUES (?)")
      .run(chatName);
  }

  unblockGroup(chatName: string): void {
    this.db
      .prepare("DELETE FROM blocked_groups WHERE chat_name = ?")
      .run(chatName);
  }

  isGroupBlocked(chatName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM blocked_groups WHERE chat_name = ?")
      .get(chatName);
    return !!row;
  }

  getBlockedGroups(): string[] {
    const rows = this.db
      .prepare("SELECT chat_name FROM blocked_groups ORDER BY blocked_at DESC")
      .all() as any[];
    return rows.map((r) => r.chat_name);
  }

  // ── Per-tenant soft block list ──────────────────────────────────────────
  blockGroupForTenant(tenantId: string, chatName: string): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO tenant_blocked_groups (tenant_id, chat_name) VALUES (?, ?)"
      )
      .run(tenantId, chatName);
  }

  unblockGroupForTenant(tenantId: string, chatName: string): void {
    this.db
      .prepare(
        "DELETE FROM tenant_blocked_groups WHERE tenant_id = ? AND chat_name = ?"
      )
      .run(tenantId, chatName);
  }

  isGroupBlockedForTenant(tenantId: string, chatName: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM tenant_blocked_groups WHERE tenant_id = ? AND chat_name = ?"
      )
      .get(tenantId, chatName);
    return !!row;
  }

  getBlockedGroupsForTenant(tenantId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT chat_name FROM tenant_blocked_groups WHERE tenant_id = ? ORDER BY blocked_at DESC"
      )
      .all(tenantId) as any[];
    return rows.map((r) => r.chat_name);
  }

  // ── Curated-events index ────────────────────────────────────────────────
  /** Returns a Set of URLs curated by the given source (e.g., "dearcrisis-luma"). */
  getCuratedUrls(source: string): Set<string> {
    const rows = this.db
      .prepare("SELECT url FROM curated_events WHERE source = ?")
      .all(source) as any[];
    return new Set(rows.map((r) => String(r.url)));
  }

  /** Returns a map url → array of sources that curated it. Used by /api/events
   *  to tag each event with the curators that include it. */
  getCuratorsByUrl(): Map<string, string[]> {
    const rows = this.db
      .prepare("SELECT url, source FROM curated_events")
      .all() as any[];
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const url = String(r.url);
      if (!out.has(url)) out.set(url, []);
      out.get(url)!.push(String(r.source));
    }
    return out;
  }

  /** Replace the curated set for a single source (atomic). */
  replaceCuratedForSource(source: string, entries: Array<{ url: string; lumaEventId?: string | null; name?: string | null; startsAt?: string | null }>): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM curated_events WHERE source = ?").run(source);
      const ins = this.db.prepare(
        "INSERT OR IGNORE INTO curated_events (source, luma_event_id, url, name, starts_at) VALUES (?, ?, ?, ?, ?)"
      );
      for (const e of entries) {
        if (!e.url) continue;
        ins.run(source, e.lumaEventId || null, e.url, e.name || null, e.startsAt || null);
      }
    });
    tx();
  }

  getGroupStats(): GroupStats[] {
    const msgCounts = this.db
      .prepare("SELECT chat_name, COUNT(*) as cnt FROM processed_messages GROUP BY chat_name")
      .all() as any[];

    const evtCounts = this.db
      .prepare("SELECT source_chat, COUNT(*) as cnt FROM events GROUP BY source_chat")
      .all() as any[];

    const lastActiveRows = this.db
      .prepare("SELECT source_chat, MAX(date) as last_date FROM events GROUP BY source_chat")
      .all() as any[];

    const topCatRows = this.db
      .prepare(
        "SELECT source_chat, category, COUNT(*) as cnt FROM events GROUP BY source_chat, category ORDER BY source_chat, cnt DESC"
      )
      .all() as any[];

    const evtMap = new Map<string, number>();
    for (const row of evtCounts) {
      evtMap.set(row.source_chat, row.cnt);
    }

    const lastActiveMap = new Map<string, string>();
    for (const row of lastActiveRows) {
      lastActiveMap.set(row.source_chat, row.last_date);
    }

    const topCatMap = new Map<string, string[]>();
    for (const row of topCatRows) {
      if (!topCatMap.has(row.source_chat)) topCatMap.set(row.source_chat, []);
      const arr = topCatMap.get(row.source_chat)!;
      if (arr.length < 3) arr.push(row.category);
    }

    return msgCounts
      .map((row) => {
        const eventCount = evtMap.get(row.chat_name) || 0;
        return {
          chatName: row.chat_name,
          messageCount: row.cnt,
          eventCount,
          ratio: row.cnt > 0 ? eventCount / row.cnt : 0,
          lastActive: lastActiveMap.get(row.chat_name) || null,
          topCategories: topCatMap.get(row.chat_name) || [],
        };
      })
      .sort((a, b) => b.ratio - a.ratio);
  }

  getTotalStats(): { totalMessages: number; totalEvents: number } {
    const msgs = this.db.prepare("SELECT COUNT(*) as cnt FROM processed_messages").get() as any;
    const evts = this.db.prepare("SELECT COUNT(*) as cnt FROM events").get() as any;
    return { totalMessages: msgs.cnt, totalEvents: evts.cnt };
  }

  /** Clear processed messages within a time window so they can be re-extracted. */
  clearProcessedMessagesSince(cutoffTimestamp: number): number {
    const result = this.db
      .prepare("DELETE FROM processed_messages WHERE timestamp >= ?")
      .run(cutoffTimestamp);
    return result.changes;
  }

  getLastProcessedTimestamp(): number | null {
    const row = this.db
      .prepare("SELECT MAX(timestamp) as ts FROM processed_messages")
      .get() as any;
    return row?.ts ?? null;
  }

  /** Returns the Unix epoch (seconds) of the most recently created event, or null if no events. */
  getLastEventCreatedTimestamp(): number | null {
    const row = this.db
      .prepare("SELECT MAX(created_at) as ca FROM events")
      .get() as any;
    if (!row?.ca) return null;
    return Math.floor(new Date(row.ca + "Z").getTime() / 1000);
  }

  getAllProcessedMessages(): { message_id: string; chat_name: string; body: string; timestamp: number }[] {
    return this.db
      .prepare("SELECT message_id, chat_name, body, timestamp FROM processed_messages")
      .all() as any[];
  }

  private mapRow(row: any): StoredEvent {
    return {
      hash: row.hash,
      name: row.name,
      date: row.date,
      startTime: row.start_time,
      endTime: row.end_time,
      endDate: row.end_date,
      location: row.location,
      description: row.description || "",
      url: row.url,
      category: row.category,
      sourceChat: row.source_chat,
      sourceText: row.source_text || "",
      favorited: !!row.favorited,
      createdAt: row.created_at,
      airtableRecordId: row.airtable_record_id || null,
    };
  }

  /** Store the Airtable record ID for an event. */
  setAirtableRecordId(hash: string, recordId: string): void {
    this.stmts.setAirtableId.run(recordId, hash);
  }

  /** Get all events that haven't been synced to Airtable yet. */
  /** Returns events that have an Airtable record (created previously), used to
   *  push the current SQLite state back to Airtable when local data changed
   *  outside the normal updateEvent() path (e.g., the repair script's raw SQL). */
  getEventsWithAirtableId(): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE airtable_record_id IS NOT NULL AND airtable_record_id != '' ORDER BY date ASC")
      .all() as any[];
    return rows.map(this.mapRow);
  }

  getEventsWithoutAirtableId(): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE airtable_record_id IS NULL OR airtable_record_id = '' ORDER BY date ASC")
      .all() as any[];
    return rows.map(this.mapRow);
  }

  // ── Maintenance methods ──

  getTableCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    const tables = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all() as { name: string }[];
    for (const t of tables) {
      try {
        const row = this.db.prepare(`SELECT COUNT(*) as c FROM "${t.name}"`).get() as { c: number };
        counts[t.name] = row.c;
      } catch { /* skip */ }
    }
    return counts;
  }

  /** Get estimated byte sizes per table using dbstat virtual table */
  getTableSizes(): Record<string, number> {
    const sizes: Record<string, number> = {};
    try {
      const rows = this.db.prepare(
        `SELECT name, SUM(pgsize) as size FROM dbstat GROUP BY name ORDER BY size DESC`
      ).all() as { name: string; size: number }[];
      for (const r of rows) {
        sizes[r.name] = r.size;
      }
    } catch {
      // dbstat not available — fall back to page_count * page_size estimate
    }
    return sizes;
  }

  vacuum(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.exec("VACUUM");
  }

  pruneOldMessageBodies(olderThanSec: number): number {
    const cutoff = Math.floor(Date.now() / 1000) - olderThanSec;
    const result = this.db.prepare(
      "UPDATE processed_messages SET body = '' WHERE timestamp < ? AND body != ''"
    ).run(cutoff);
    return result.changes;
  }

  countPrunableMessageBodies(olderThanSec: number): number {
    const cutoff = Math.floor(Date.now() / 1000) - olderThanSec;
    const row = this.db.prepare(
      "SELECT COUNT(*) as c FROM processed_messages WHERE timestamp < ? AND body != ''"
    ).get(cutoff) as { c: number };
    return row.c;
  }

}
