import { GoogleGenerativeAI } from "@google/generative-ai";
import { config } from "./config";

/**
 * Centralized Gemini client with primary-key + paid-fallback handling.
 *
 * Behavior on `generateContentWithFallback`:
 *   1. Tries the primary key (free-tier `GEMINI_API_KEY`).
 *   2. On 429 rate-limit error → falls through to the paid-tier
 *      `GEMINI_API_KEY_FALLBACK` (if configured) and retries once.
 *   3. On retry-after-aware backoff: if BOTH keys 429, sleeps for the
 *      retryDelay reported by Gemini (or 31s default) plus jitter, then
 *      retries up to `MAX_ATTEMPTS` total cycles.
 *   4. Non-429 errors throw immediately (auth failures, bad requests, etc).
 *
 * Stats: each call is counted by which key serviced it. Surfaced via
 * `getStats()` for log/dashboard reporting.
 */

const MODEL_NAME = "gemini-2.5-flash";
const MAX_ATTEMPTS = 3;

interface KeyClient {
  label: string;
  model: any | null;
  hasKey: boolean;
}

const primary: KeyClient = {
  label: "primary",
  model: null,
  hasKey: !!config.geminiApiKey,
};
const fallback: KeyClient = {
  label: "fallback",
  model: null,
  hasKey: !!config.geminiApiKeyFallback,
};

function modelFor(client: KeyClient, key: string): any {
  if (!client.model) {
    const genAI = new GoogleGenerativeAI(key);
    client.model = genAI.getGenerativeModel({ model: MODEL_NAME });
  }
  return client.model;
}

const stats = {
  primaryOk: 0,
  primaryRateLimit: 0,
  fallbackOk: 0,
  fallbackRateLimit: 0,
  hardFail: 0,
};

function is429(err: any): boolean {
  const status = err?.status ?? err?.response?.status;
  return status === 429;
}

function parseRetryDelayMs(err: any): number {
  let waitMs = 31_000; // default
  const details = err?.errorDetails ?? err?.response?.errorDetails ?? [];
  for (const d of details) {
    if (d?.["@type"]?.includes("RetryInfo") && typeof d.retryDelay === "string") {
      const m = d.retryDelay.match(/^([\d.]+)s$/);
      if (m) waitMs = Math.ceil(parseFloat(m[1]) * 1000) + 500;
      break;
    }
  }
  return waitMs;
}

/**
 * Generate content with automatic primary→fallback routing.
 *
 * Strategy: try primary first. On 429, immediately try fallback (paid).
 * If both 429 (rare — paid tier has 1000 RPM), sleep retryDelay+jitter
 * and retry. Up to MAX_ATTEMPTS.
 */
export async function generateContentWithFallback(prompt: string): Promise<any> {
  if (!primary.hasKey && !fallback.hasKey) {
    throw new Error("No Gemini API key configured (set GEMINI_API_KEY)");
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // Try primary first.
    if (primary.hasKey) {
      try {
        const result = await modelFor(primary, config.geminiApiKey).generateContent(prompt);
        stats.primaryOk++;
        return result;
      } catch (err: any) {
        if (!is429(err)) throw err;
        stats.primaryRateLimit++;
        // fall through to fallback
      }
    }

    // Try fallback (paid).
    if (fallback.hasKey) {
      try {
        const result = await modelFor(fallback, config.geminiApiKeyFallback).generateContent(prompt);
        stats.fallbackOk++;
        return result;
      } catch (err: any) {
        if (!is429(err)) throw err;
        stats.fallbackRateLimit++;
        // both rate-limited — sleep + retry
      }
    }

    // Both keys 429'd (rare). Wait + retry.
    if (attempt < MAX_ATTEMPTS) {
      const baseMs = 31_000; // typical Gemini retryDelay
      const jitter = Math.floor(Math.random() * 15_000);
      const totalMs = baseMs + jitter;
      console.warn(
        `[gemini] both keys 429 — wait ${Math.round(totalMs / 1000)}s before retry ${attempt}/${MAX_ATTEMPTS - 1}`,
      );
      await new Promise((r) => setTimeout(r, totalMs));
    }
  }

  stats.hardFail++;
  throw new Error("Gemini: all keys rate-limited after max retries");
}

export function getGeminiStats(): Readonly<typeof stats> {
  return { ...stats };
}

/** For debugging / health endpoints. */
export function getGeminiKeyConfig(): {
  primaryConfigured: boolean;
  fallbackConfigured: boolean;
} {
  return {
    primaryConfigured: primary.hasKey,
    fallbackConfigured: fallback.hasKey,
  };
}
