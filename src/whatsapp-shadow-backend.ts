/**
 * Shadow backend — runs both wwebjs and the bridge in parallel.
 *
 * wwebjs remains the AUTHORITATIVE source feeding all sub-apps (no behavior
 * change vs. `WA_BACKEND=wwebjs`). The bridge is connected purely as an
 * observer: every incoming message envelope is appended to a JSONL log at
 * `~/.local/share/wa-native-bridge/shadow-comparison.jsonl`.
 *
 * The diff script that consumes that log lives in the wa-stack monorepo
 * (`packages/bridge-client/scripts/phase4-shadow-diff.ts`) and runs out of
 * band — see plan Phase 4 Task 4.2. This backend's only job is producing
 * the data feed.
 *
 * Cutover gate: spec §12 Phase 4 cutover criteria (1) "Only in wwebjs"
 * count = 0, (2) media SHA-256 match ≥ 49/50, (3) sender JID match = 100%,
 * (4) bridge uptime = 100% over 48 h.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { WhatsAppClient } from "./whatsapp";
import { WhatsAppBridgeBackend } from "./whatsapp-bridge-backend";
import type {
  BufferedMessage,
  FlushCallback,
  ReadyCallback,
  RawMessageListener,
  WhatsAppBackend,
} from "./whatsapp-backend";

const SHADOW_LOG_DIR = path.join(os.homedir(), ".local/share/wa-native-bridge");
const SHADOW_LOG_PATH = path.join(SHADOW_LOG_DIR, "shadow-comparison.jsonl");

interface BridgeInboundMessage {
  stanzaId: string | null;
  id: string;
  chatId: string;
  fromId: string;
  fromName: string | null;
  isGroup: boolean;
  groupName: string | null;
  body: string;
  timestamp: number;
  raw: object;
}

interface BridgeClientLike {
  on(event: string, cb: (...args: any[]) => any): void;
  subscribe(args: {
    consumerId: string;
    fromCursor?: "persisted" | "now" | number;
  }): Promise<void>;
  close(): Promise<void>;
}

export class WhatsAppShadowBackend implements WhatsAppBackend {
  private readonly primary: WhatsAppClient;
  /** Lazy: opened in start() only if shadow logging actually starts. */
  private bridge: BridgeClientLike | null = null;
  private logStream: fs.WriteStream | null = null;

  constructor() {
    this.primary = new WhatsAppClient();
  }

  // ─── lifecycle ────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Primary first — it's the source of truth feeding all consumers.
    await this.primary.start();

    // Best-effort bridge connection. If the bridge daemon isn't up, log a
    // warning but DO NOT fail — wwebjs stays the source of truth either way.
    try {
      this.openLogStream();
      const mod = await import("@wa-stack/bridge-client");
      const BridgeClient = (mod as any).BridgeClient;
      const socketPath = process.env.WA_BRIDGE_SOCKET
        ?? path.join(os.homedir(), ".local/run/wa-bridge/wa-bridge.sock");
      const bridge: BridgeClientLike = new BridgeClient({
        socketPath,
        outboundConsumerId: "events-nyc-shadow",
      });
      bridge.on("message", (m: BridgeInboundMessage) => this.recordEnvelope(m));
      bridge.on("error", (err: Error) =>
        console.warn("[shadow-backend] bridge error:", err.message),
      );
      bridge.on("disconnected", () =>
        console.warn("[shadow-backend] bridge disconnected"),
      );
      await bridge.subscribe({
        consumerId: "events-nyc-shadow",
        fromCursor: "now",
      });
      this.bridge = bridge;
      console.log(
        `[shadow-backend] Bridge observer attached, logging to ${SHADOW_LOG_PATH}`,
      );
    } catch (err: any) {
      console.warn(
        "[shadow-backend] Could not attach bridge observer (wwebjs path " +
          "remains source of truth):",
        err?.message || err,
      );
    }
  }

  async stop(): Promise<void> {
    await this.primary.stop();
    if (this.bridge) {
      try {
        await this.bridge.close();
      } catch (err) {
        console.error("[shadow-backend] bridge close error:", err);
      }
      this.bridge = null;
    }
    if (this.logStream) {
      this.logStream.end();
      this.logStream = null;
    }
  }

  async shutdown(): Promise<void> {
    return this.stop();
  }

  // ─── delegate everything else to the primary (wwebjs) ────────────────

  isConnected(): boolean {
    return this.primary.isConnected();
  }

  getQrCode(): string | null {
    return this.primary.getQrCode();
  }

  getCurrentQr(): string | null {
    return this.primary.getCurrentQr();
  }

  getDisconnectGapMinutes(): number | null {
    return this.primary.getDisconnectGapMinutes();
  }

  clearDisconnectGap(): void {
    this.primary.clearDisconnectGap();
  }

  setFlushHandler(handler: FlushCallback): void {
    this.primary.setFlushHandler(handler);
  }

  setReadyHandler(handler: ReadyCallback): void {
    this.primary.setReadyHandler(handler);
  }

  setGroupBlockedCheck(check: (chatName: string) => boolean): void {
    this.primary.setGroupBlockedCheck(check);
  }

  setOnFlush(cb: FlushCallback): void {
    this.primary.setOnFlush(cb);
  }

  setOnReady(cb: ReadyCallback): void {
    this.primary.setOnReady(cb);
  }

  setIsGroupBlocked(cb: ((chatName: string) => boolean) | null): void {
    this.primary.setIsGroupBlocked(cb);
  }

  addRawMessageListener(listener: RawMessageListener): void {
    this.primary.addRawMessageListener(listener);
  }

  async sendMessage(to: string, text: string): Promise<void> {
    // Outbound stays on wwebjs until cutover — see plan Phase 4.4.
    return this.primary.sendMessage(to, text);
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    return this.primary.requestPairingCode(phoneNumber);
  }

  async getChatByName(name: string): Promise<any | null> {
    return this.primary.getChatByName(name);
  }

  async getGroupChatByName(name: string): Promise<any | null> {
    return this.primary.getGroupChatByName(name);
  }

  async fetchRecentMessages(
    hours?: number,
    onGroupProgress?: (scanned: number, total: number) => void,
  ): Promise<BufferedMessage[]> {
    return this.primary.fetchRecentMessages(hours, onGroupProgress);
  }

  getClient(): any {
    return this.primary.getClient();
  }

  async inspectIndexedDB(): Promise<any> {
    return this.primary.inspectIndexedDB();
  }

  async cleanIndexedDB(options?: { dryRun?: boolean }): Promise<any> {
    return this.primary.cleanIndexedDB(options);
  }

  // ─── shadow logging ──────────────────────────────────────────────────

  private openLogStream(): void {
    try {
      fs.mkdirSync(SHADOW_LOG_DIR, { recursive: true, mode: 0o700 });
      this.logStream = fs.createWriteStream(SHADOW_LOG_PATH, {
        flags: "a",
        mode: 0o600,
      });
    } catch (err) {
      console.warn("[shadow-backend] Could not open log stream:", err);
    }
  }

  private recordEnvelope(m: BridgeInboundMessage): void {
    if (!this.logStream) return;
    const record = {
      recordedAt: new Date().toISOString(),
      source: "bridge",
      stanzaId: m.stanzaId,
      id: m.id,
      chatId: m.chatId,
      fromId: m.fromId,
      fromName: m.fromName,
      isGroup: m.isGroup,
      groupName: m.groupName,
      body: m.body,
      timestamp: m.timestamp,
    };
    try {
      this.logStream.write(JSON.stringify(record) + "\n");
    } catch (err) {
      // Don't let logging failures crash anything.
      console.warn("[shadow-backend] log write failed:", err);
    }
  }
}
