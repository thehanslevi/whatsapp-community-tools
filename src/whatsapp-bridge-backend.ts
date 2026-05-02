/**
 * BridgeClient-backed `WhatsAppBackend` implementation.
 *
 * Talks to `wa-native-bridge` over a Unix socket. Inbound messages come from
 * the daemon's tail of `ChatStorage.sqlite`; outbound goes via Baileys
 * (linked device #2). See spec §6.4 / §16.2 for the full transport contract.
 *
 * Status: SCAFFOLD — implements the full `WhatsAppBackend` surface, but
 * several wwebjs-specific methods (`getClient()`, `inspectIndexedDB`,
 * `cleanIndexedDB`, raw message listeners) cannot be honored by the bridge
 * and either throw or no-op with a warning. Sub-apps that depend on those
 * surfaces (friends/relationship/metacrisis raw listeners) need porting
 * before `WA_BACKEND=bridge` can be cut over in production.
 *
 * Production cutover happens AFTER the 48 h shadow run validation gate
 * passes (see plan Phase 4.3-4.4 and spec §12 Phase 4).
 */

import os from "os";
import path from "path";
import { config } from "./config";
import type {
  BufferedMessage,
  FlushCallback,
  ReadyCallback,
  RawMessageListener,
  WhatsAppBackend,
} from "./whatsapp-backend";

// ─── Default socket path ───────────────────────────────────────────────────
//
// Per spec §17.1 the socket lives in a private user dir. Operator can
// override via `WA_BRIDGE_SOCKET` env var (e.g. for tests).
const DEFAULT_SOCKET_PATH = path.join(
  os.homedir(),
  ".local/run/wa-bridge/wa-bridge.sock",
);

const CONSUMER_ID = "events-nyc";

function isAllowedPrivateChat(chatName: string): boolean {
  const lower = chatName.toLowerCase();
  return config.allowedPrivateChats.some((name) => lower.includes(name));
}

// ─── Inline bridge-client types ────────────────────────────────────────────
//
// We `import("@wa-stack/bridge-client")` lazily at runtime (the package is
// ESM-only; events-nyc is CommonJS — `require()` would fail). We therefore
// can't rely on TypeScript to type-check the bridge-client surface here.
// These minimal local types mirror what we use; if they drift from the
// upstream package, the upstream tests catch it.

interface BridgeInboundMessage {
  source: "whatsapp" | "imessage";
  id: string;
  stanzaId: string | null;
  chatId: string;
  fromId: string;
  fromName: string | null;
  isGroup: boolean;
  groupName: string | null;
  body: string;
  timestamp: number; // ms epoch
  media: unknown;
  raw: object;
}

interface BridgeChatSummary {
  chatId: string | null;
  chatName: string | null;
  isGroup: boolean;
  lastMessageDate: number | null;
  unreadCount: number;
  messageCount: number;
}

interface BridgeClientLike {
  on(event: "message", cb: (m: BridgeInboundMessage) => void | Promise<void>): void;
  on(event: "connected" | "disconnected" | "logged-out", cb: () => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  subscribe(args: {
    consumerId: string;
    filter?: { jids?: string[]; groups?: string[] };
    fromCursor?: "persisted" | "now" | number;
  }): Promise<void>;
  sendText(chatId: string, text: string): Promise<{ messageId: string; stanzaId: string }>;
  listChats(args?: { limit?: number; search?: string }): Promise<BridgeChatSummary[]>;
  getMessageHistory(args: {
    chatId: string;
    limit: number;
    before?: number;
  }): Promise<BridgeInboundMessage[]>;
  close(): Promise<void>;
}

export class WhatsAppBridgeBackend implements WhatsAppBackend {
  private client: BridgeClientLike | null = null;
  private buffer: BufferedMessage[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private onFlush: FlushCallback | null = null;
  private onReady: ReadyCallback | null = null;
  private isGroupBlocked: ((chatName: string) => boolean) | null = null;
  private rawListenersWarned = false;
  private ready = false;
  private disconnectedAt: number | null = null;
  private readonly socketPath: string;

  constructor(socketPath?: string) {
    this.socketPath = socketPath
      ?? process.env.WA_BRIDGE_SOCKET
      ?? DEFAULT_SOCKET_PATH;
  }

  // ─── lifecycle ────────────────────────────────────────────────────────

  async start(): Promise<void> {
    console.log(`[bridge-backend] Connecting to ${this.socketPath}...`);
    // Lazy ESM import (the package is `"type": "module"`; events-nyc is
    // CommonJS — require() can't resolve ESM exports).
    const mod = (await import("@wa-stack/bridge-client")) as {
      BridgeClient: new (opts: {
        socketPath: string;
        outboundConsumerId?: string;
      }) => BridgeClientLike;
    };
    const client: BridgeClientLike = new mod.BridgeClient({
      socketPath: this.socketPath,
      // Subscribe call below sets the active consumerId; `outboundConsumerId`
      // is a defense-in-depth fallback so outbound calls work even before
      // subscribe() resolves.
      outboundConsumerId: CONSUMER_ID,
    });
    this.client = client;

    client.on("message", (m) => this.handleInbound(m));
    client.on("connected", () => {
      this.ready = true;
      console.log("[bridge-backend] connected");
    });
    client.on("disconnected", () => {
      this.ready = false;
      this.disconnectedAt = Date.now();
      console.warn("[bridge-backend] disconnected");
    });
    client.on("error", (err: Error) => {
      console.error("[bridge-backend] error:", err.message);
    });

    await client.subscribe({
      consumerId: CONSUMER_ID,
      // Phase 4 bootstrap policy: do not backfill 125k+ messages on first
      // connect — see spec §12 Phase 4 + §17.8.
      fromCursor: "now",
    });

    this.startFlushTimer();
    this.ready = true;

    if (this.onReady) {
      try {
        await this.onReady();
      } catch (err) {
        console.error("[bridge-backend] onReady handler error:", err);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
    if (this.client) {
      try {
        await this.client.close();
      } catch (err) {
        console.error("[bridge-backend] close error:", err);
      }
      this.client = null;
    }
    this.ready = false;
  }

  async shutdown(): Promise<void> {
    return this.stop();
  }

  // ─── status ────────────────────────────────────────────────────────────

  isConnected(): boolean {
    return this.ready;
  }

  getQrCode(): string | null {
    // The bridge daemon handles pairing via its own `pair.ts` script — there
    // is no QR exposed over the JSON-RPC contract.
    return null;
  }

  getCurrentQr(): string | null {
    return null;
  }

  getDisconnectGapMinutes(): number | null {
    if (!this.disconnectedAt) return null;
    return Math.round((Date.now() - this.disconnectedAt) / 60000);
  }

  clearDisconnectGap(): void {
    this.disconnectedAt = null;
  }

  // ─── handler registration ────────────────────────────────────────────

  setFlushHandler(handler: FlushCallback): void {
    this.onFlush = handler;
  }

  setReadyHandler(handler: ReadyCallback): void {
    this.onReady = handler;
  }

  setGroupBlockedCheck(check: (chatName: string) => boolean): void {
    this.isGroupBlocked = check;
  }

  setOnFlush(cb: FlushCallback): void {
    this.onFlush = cb;
  }

  setOnReady(cb: ReadyCallback): void {
    this.onReady = cb;
  }

  setIsGroupBlocked(cb: ((chatName: string) => boolean) | null): void {
    this.isGroupBlocked = cb;
  }

  /**
   * NO-OP in bridge mode. The wwebjs `Message` object is not transportable
   * over the JSON-RPC contract — sub-apps that rely on raw access (friends,
   * relationship, metacrisis) need a port to consume `InboundMessage`
   * directly. This is out of scope for the Phase 4 refactor; warn loudly
   * once so the operator notices missing handler activity in shadow logs.
   */
  addRawMessageListener(_listener: RawMessageListener): void {
    if (!this.rawListenersWarned) {
      console.warn(
        "[bridge-backend] addRawMessageListener() is a NO-OP in bridge mode. " +
          "Sub-apps depending on raw wwebjs Message objects (friends/relationship/metacrisis) " +
          "will not receive events until they're ported to the BridgeClient surface.",
      );
      this.rawListenersWarned = true;
    }
  }

  // ─── outbound ──────────────────────────────────────────────────────────

  async sendMessage(to: string, text: string): Promise<void> {
    if (!this.client) throw new Error("Bridge backend not started");
    await this.client.sendText(to, text);
  }

  async requestPairingCode(_phoneNumber: string): Promise<string> {
    throw new Error(
      "[bridge-backend] requestPairingCode() not supported. Use the daemon's " +
        "`pnpm --filter wa-native-bridge pair` script to add linked device #2.",
    );
  }

  // ─── chat lookup / reads ────────────────────────────────────────────────

  async getChatByName(name: string): Promise<any | null> {
    if (!this.client) return null;
    const lower = name.toLowerCase();
    let chats: BridgeChatSummary[];
    try {
      chats = await this.client.listChats({ search: name });
    } catch (err) {
      console.error("[bridge-backend] listChats failed:", err);
      return null;
    }
    const found = chats.find(
      (c) =>
        !c.isGroup &&
        !!c.chatName &&
        c.chatName.toLowerCase().includes(lower),
    );
    if (!found) return null;
    return this.makeChatShim(found);
  }

  async getGroupChatByName(name: string): Promise<any | null> {
    if (!this.client) return null;
    const lower = name.toLowerCase();
    let chats: BridgeChatSummary[];
    try {
      chats = await this.client.listChats({ search: name });
    } catch (err) {
      console.error("[bridge-backend] listChats failed:", err);
      return null;
    }
    const found = chats.find(
      (c) =>
        c.isGroup &&
        !!c.chatName &&
        c.chatName.toLowerCase().includes(lower),
    );
    if (!found) return null;
    return this.makeChatShim(found);
  }

  async fetchRecentMessages(
    hours = 168,
    onGroupProgress?: (scanned: number, total: number) => void,
  ): Promise<BufferedMessage[]> {
    if (!this.client) {
      console.log("[bridge-backend] fetchRecentMessages: client not ready");
      return [];
    }

    const cutoffMs = Date.now() - hours * 60 * 60 * 1000;
    const out: BufferedMessage[] = [];

    let chats: BridgeChatSummary[];
    try {
      chats = await this.client.listChats({ limit: 1000 });
    } catch (err) {
      console.error("[bridge-backend] listChats failed:", err);
      return [];
    }

    // Same filter logic as wwebjs: only chats we monitor.
    const monitored = chats.filter((c) => {
      if (!c.chatName) return false;
      if (isAllowedPrivateChat(c.chatName)) return true;
      if (!c.isGroup) return false;
      if (this.isGroupBlocked && this.isGroupBlocked(c.chatName)) return false;
      return true;
    });

    if (onGroupProgress) onGroupProgress(0, monitored.length);

    let i = 0;
    for (const c of monitored) {
      i++;
      if (onGroupProgress) onGroupProgress(i, monitored.length);
      if (!c.chatId) continue;
      try {
        const messages = await this.client.getMessageHistory({
          chatId: c.chatId,
          limit: 500,
        });
        for (const m of messages) {
          if (!m.body || !m.body.trim()) continue;
          if (m.timestamp < cutoffMs) continue;
          out.push(this.toBufferedMessage(m));
        }
      } catch (err: any) {
        console.error(
          `[bridge-backend] getMessageHistory("${c.chatName}") failed:`,
          err?.message || err,
        );
      }
    }

    return out;
  }

  // ─── wwebjs-only escape hatches ─────────────────────────────────────────

  getClient(): any {
    // index.ts and several sub-apps call `whatsapp.getClient().getChats()`
    // and reach into `pupPage`. There is no equivalent in bridge mode.
    // Return a minimal shim that returns an empty list so the immediate call
    // sites don't crash; surfaces relying on `pupPage` will throw.
    console.warn(
      "[bridge-backend] getClient() called — returning empty-shim. " +
        "Caller expects wwebjs internals; will likely fail.",
    );
    return {
      getChats: async () => [],
      pupPage: undefined,
    };
  }

  async inspectIndexedDB(): Promise<any> {
    throw new Error("inspectIndexedDB() not available in bridge mode");
  }

  async cleanIndexedDB(_options?: { dryRun?: boolean }): Promise<any> {
    throw new Error("cleanIndexedDB() not available in bridge mode");
  }

  // ─── internals ─────────────────────────────────────────────────────────

  private async handleInbound(m: BridgeInboundMessage): Promise<void> {
    // Ignore non-text messages until an apps-side consumer ports raw access.
    if (!m.body || !m.body.trim()) return;

    const chatName = m.groupName ?? m.fromName ?? m.chatId;

    // Apply the same allow/block filtering wwebjs uses, so monitored chats
    // match across backends during shadow run.
    if (m.isGroup) {
      if (this.isGroupBlocked && this.isGroupBlocked(chatName)) return;
    } else {
      if (!isAllowedPrivateChat(chatName)) return;
    }

    const buffered: BufferedMessage = this.toBufferedMessage(m);
    this.buffer.push(buffered);
    console.log(
      `[bridge-backend] +1 from "${chatName}" (${this.buffer.length} queued)`,
    );

    if (this.buffer.length >= config.batchMaxMessages) {
      await this.flush();
    }
  }

  private toBufferedMessage(m: BridgeInboundMessage): BufferedMessage {
    return {
      // BufferedMessage.id mirrors what events.db's `processed_messages.id`
      // is keyed on. wwebjs uses `Message.id._serialized`; the bridge's
      // canonical equivalent is `stanzaId` (when present) or the
      // bridge-assigned id.
      id: m.stanzaId ?? m.id,
      chatName: m.groupName ?? m.fromName ?? m.chatId,
      body: m.body,
      // BufferedMessage.timestamp is seconds (matches wwebjs Message.timestamp).
      timestamp: Math.floor(m.timestamp / 1000),
      from: m.fromId,
    };
  }

  private startFlushTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => {
      if (this.buffer.length > 0) {
        void this.flush();
      }
    }, config.batchIntervalMs);
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0 || !this.onFlush) return;
    const batch = [...this.buffer];
    this.buffer = [];
    console.log(`[bridge-backend] Flushing batch of ${batch.length} messages...`);
    try {
      await this.onFlush(batch);
    } catch (err) {
      console.error("[bridge-backend] Flush error:", err);
    }
  }

  /**
   * Build a minimal wwebjs-shaped `chat` shim from a bridge `ChatSummary`.
   * Many call sites in `index.ts` expect `chat.id._serialized`,
   * `chat.name`, `chat.sendMessage(text)`, etc. We can satisfy the common
   * ones with the bridge's `sendText` API; deeper surfaces (`fetchMessages`,
   * `participants`, etc.) return empty/stub values with a warning.
   */
  private makeChatShim(c: BridgeChatSummary): any {
    const chatId = c.chatId ?? "";
    const sendFn = (text: string) => this.sendMessage(chatId, text);
    return {
      id: { _serialized: chatId },
      name: c.chatName ?? chatId,
      isGroup: c.isGroup,
      participants: c.isGroup ? [{}] : [],
      sendMessage: sendFn,
      fetchMessages: async () => {
        console.warn(
          "[bridge-backend] chat.fetchMessages() not implemented — returning [].",
        );
        return [];
      },
      getContact: async () => ({ name: c.chatName, pushname: c.chatName }),
    };
  }
}
