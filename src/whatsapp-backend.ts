/**
 * WhatsApp backend abstraction for whatsapp-events-nyc.
 *
 * Phase 4 of the wa-native-bridge migration introduces a swappable backend
 * layer behind a `WA_BACKEND` env var. There are three implementations:
 *
 *   - `wwebjs`  : the original whatsapp-web.js + headless Chromium client
 *                 (`./whatsapp.ts`). The DEFAULT — zero behavior change.
 *   - `bridge`  : the new Unix-socket-based bridge backed by the
 *                 `wa-native-bridge` daemon via `@wa-stack/bridge-client`
 *                 (`./whatsapp-bridge-backend.ts`).
 *   - `shadow`  : runs both backends in parallel; wwebjs is the source of
 *                 truth feeding sub-apps, the bridge is logged for diff
 *                 (`./whatsapp-shadow-backend.ts`).
 *
 * The interface below is the SUPERSET of every method any consumer
 * (`index.ts`, the 6 sub-apps under `src/apps/*`) actually calls today —
 * derived empirically from the existing `WhatsAppClient` class.
 *
 * Design constraint: the existing `WhatsAppClient` class in `./whatsapp.ts`
 * stays. Its public method names remain unchanged so consumers keep
 * compiling. New backends implement the same surface. Methods that don't
 * map cleanly to the bridge transport (e.g. `getClient()` returning a raw
 * whatsapp-web.js Client, `inspectIndexedDB` poking Chromium internals) are
 * documented as "wwebjs-only" — bridge backends throw or no-op with a
 * warning.
 */

// ─── Re-exports from `./whatsapp.ts` ───────────────────────────────────────
//
// `BufferedMessage`, `RawMessageListener`, and `Message` are imported by
// other modules from `./whatsapp` today. To keep that import path working
// without forcing every consumer to re-route, those types continue to be
// declared in `./whatsapp.ts` and re-exported there. We mirror them here so
// that *new* code (the bridge backends) can depend on this single file
// without pulling in `whatsapp-web.js`.

export interface BufferedMessage {
  id: string;
  chatName: string;
  body: string;
  timestamp: number;
  from: string;
}

/**
 * Listener signature used by the friends/relationship/metacrisis handlers.
 * The `msg` and `chat` are loosely typed `any` because the wwebjs `Message`
 * surface is huge and the bridge has no equivalent — see the bridge backend
 * for the no-op behavior.
 */
export type RawMessageListener = (msg: any, chat: any) => Promise<void>;

export type FlushCallback = (messages: BufferedMessage[]) => Promise<void>;
export type ReadyCallback = () => Promise<void>;

// ─── Backend interface ─────────────────────────────────────────────────────

/**
 * The superset of methods any consumer of `WhatsAppClient` calls today.
 * Both the wwebjs implementation in `./whatsapp.ts` and the new bridge
 * implementation must satisfy this contract.
 *
 * Method-naming note: handler-set methods use the legacy `setFlushHandler` /
 * `setReadyHandler` / `setGroupBlockedCheck` names because that's what
 * `index.ts` already calls. The Phase 4 plan referenced `setOnFlush` etc.;
 * those are provided as aliases via `setOnFlush` / `setOnReady` /
 * `setIsGroupBlocked` for new callers.
 */
export interface WhatsAppBackend {
  // ── lifecycle ───────────────────────────────────────────────────────────
  /** Connect / start polling. Resolves once the backend is ready. */
  start(): Promise<void>;
  /** Graceful shutdown — flush buffer, close connection. */
  stop(): Promise<void>;
  /** Alias for `stop()` — matches the Phase 4 plan's naming. */
  shutdown(): Promise<void>;

  // ── status ──────────────────────────────────────────────────────────────
  isConnected(): boolean;
  /** Returns the current QR string (wwebjs only — bridge returns null). */
  getQrCode(): string | null;
  /** Alias for `getQrCode()` — matches the Phase 4 plan's naming. */
  getCurrentQr(): string | null;
  /** Minutes since last disconnect, or null if no disconnect recorded. */
  getDisconnectGapMinutes(): number | null;
  /** Reset the disconnect timestamp after it's been reported. */
  clearDisconnectGap(): void;

  // ── handler registration ────────────────────────────────────────────────
  setFlushHandler(handler: FlushCallback): void;
  setReadyHandler(handler: ReadyCallback): void;
  setGroupBlockedCheck(check: (chatName: string) => boolean): void;
  /** Alias for `setFlushHandler` — Phase 4 plan naming. */
  setOnFlush(cb: FlushCallback): void;
  /** Alias for `setReadyHandler` — Phase 4 plan naming. */
  setOnReady(cb: ReadyCallback): void;
  /** Alias for `setGroupBlockedCheck` — Phase 4 plan naming. */
  setIsGroupBlocked(cb: ((chatName: string) => boolean) | null): void;

  /**
   * Register a raw-message listener — receives every `message_create` event
   * with the full wwebjs `Message` and `Chat` objects. wwebjs only; bridge
   * backends log a warning and store a no-op (raw wwebjs `Message` has no
   * cross-transport equivalent — sub-apps that depend on this surface
   * (friends/relationship/metacrisis) need to be ported separately, out of
   * scope for this refactor).
   */
  addRawMessageListener(listener: RawMessageListener): void;

  // ── outbound ────────────────────────────────────────────────────────────
  /** Send a text message to a JID (e.g. `17025762390@c.us` or `xxxxx@g.us`). */
  sendMessage(to: string, text: string): Promise<void>;
  /** Request a phone-number pairing code. wwebjs-only; bridge throws. */
  requestPairingCode(phoneNumber: string): Promise<string>;

  // ── chat lookup / reads ─────────────────────────────────────────────────
  getChatByName(name: string): Promise<any | null>;
  getGroupChatByName(name: string): Promise<any | null>;
  fetchRecentMessages(
    hours?: number,
    onGroupProgress?: (scanned: number, total: number) => void,
  ): Promise<BufferedMessage[]>;

  // ── wwebjs-only escape hatches ──────────────────────────────────────────
  /**
   * Returns the underlying wwebjs `Client` for callers that need direct
   * access (`index.ts` uses this for `getChats()` and `pupPage`). The
   * bridge implementation returns a tiny shim that throws on most methods
   * and returns an empty list from `getChats()`. Callers that need this
   * deep wwebjs surface will need porting before the bridge becomes the
   * default — but for now they continue to work in `wwebjs` mode.
   */
  getClient(): any;
  /** wwebjs Chromium-internal IndexedDB inspector. Bridge throws. */
  inspectIndexedDB(): Promise<any>;
  /** wwebjs Chromium-internal IndexedDB cleaner. Bridge throws. */
  cleanIndexedDB(options?: { dryRun?: boolean }): Promise<any>;
}

// ─── Backend selection ─────────────────────────────────────────────────────

export type WhatsAppBackendKind = "wwebjs" | "bridge" | "shadow";

/**
 * Reads the `WA_BACKEND` env var. Defaults to `wwebjs` so the production
 * daemon's behavior is unchanged unless the operator explicitly opts in to
 * the new transport.
 */
export function selectBackend(): WhatsAppBackendKind {
  const raw = (process.env.WA_BACKEND || "wwebjs").trim().toLowerCase();
  if (raw === "wwebjs" || raw === "bridge" || raw === "shadow") return raw;
  console.warn(
    `[whatsapp-backend] Unknown WA_BACKEND="${raw}", falling back to wwebjs`,
  );
  return "wwebjs";
}

/**
 * Instantiate a backend by kind. Lazily requires the implementation file so
 * that picking `wwebjs` doesn't pay the cost of loading the bridge-client
 * module (and vice-versa).
 */
export function createBackend(kind: WhatsAppBackendKind): WhatsAppBackend {
  switch (kind) {
    case "wwebjs": {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { WhatsAppClient } = require("./whatsapp");
      return new WhatsAppClient();
    }
    case "bridge": {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { WhatsAppBridgeBackend } = require("./whatsapp-bridge-backend");
      return new WhatsAppBridgeBackend();
    }
    case "shadow": {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { WhatsAppShadowBackend } = require("./whatsapp-shadow-backend");
      return new WhatsAppShadowBackend();
    }
  }
}
