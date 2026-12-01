import { request } from "node:https";
import { Result, TaggedError } from "better-result";
import type { Database } from "@/lib/db/client";
import { Clock } from "@/lib/gm/clock";
import { describeForLog } from "./errors";
import { Store, type IncomingMessageRef } from "./store";

/**
 * New-text webhooks. After each background sync tick, the incoming messages
 * stored in the last `windowMs` are compared with the ones already seen; each
 * conversation with new ones gets one POST per configured URL, `debounceMs`
 * after its first new message, naming its newest message:
 *
 *   {"event":"message.received","conversation_id":"…","message_id":"…","sent_at":"<ISO>"}
 *
 * Ids and the time only: no text, names or numbers. Receivers read the rest
 * through openrcs. The first scan of a user (at startup) only records what is
 * already stored, so a restart or a backfill of old history sends nothing.
 *
 * URLs come from OPENRCS_WEBHOOK_URLS and are secrets (a T3 hook URL carries
 * its token in the path): logs name a URL by its position only. Requests go
 * out through node:https rather than fetch, so Next's fetch instrumentation
 * never records them, and redirects are not followed.
 */

export const WEBHOOKS = {
  /** A photo and the text after it make one POST. */
  debounceMs: 45_000,
  /** Messages sent longer ago than this never trigger a POST. */
  windowMs: 60 * 60_000,
  /** One attempt's deadline. */
  timeoutMs: 10_000,
  /** Waits before the 2nd, 3rd and 4th attempt. */
  retryDelaysMs: [2_000, 10_000, 30_000],
} as const;

export type WebhookConfig = {
  readonly debounceMs: number;
  readonly windowMs: number;
  readonly timeoutMs: number;
  readonly retryDelaysMs: readonly number[];
};

/** OPENRCS_WEBHOOK_URLS has an entry that is not an absolute https URL. The URL itself is never in the message. */
export class WebhookConfigError extends TaggedError("WebhookConfigError")<{
  entry: number;
  message: string;
}> {}

export type MessageReceivedPayload = {
  readonly event: "message.received";
  readonly conversation_id: string;
  readonly message_id: string;
  readonly sent_at: string;
};

/** POSTs `body` as JSON; resolves with the HTTP status, rejects on network failure or abort. */
export type WebhookPost = (url: URL, body: string, signal: AbortSignal) => Promise<number>;

export type WebhookDeps = {
  readonly urls: readonly URL[];
  readonly post: WebhookPost;
  readonly clock: Clock;
  readonly config?: WebhookConfig;
  readonly log?: (text: string) => void;
};

export type WebhookNotifier = {
  /** Compare the stored recent incoming messages with what was seen; never throws. */
  readonly scan: (db: Database, userId: string) => Promise<void>;
  /** Same, with the messages given (tests and `scan`). */
  readonly observe: (userId: string, recent: readonly IncomingMessageRef[]) => void;
  /** Cancel pending POSTs (deliveries already started finish). */
  readonly stop: () => void;
};

const defaultLog = (text: string): void => console.warn(`[rcs:webhook] ${text}`);

/** Entries separated by commas or whitespace; empty or unset means no webhooks. */
const parseUrls = (raw: string | undefined): Result<URL[], WebhookConfigError> => {
  const entries = (raw ?? "").split(/[\s,]+/).filter((entry) => entry !== "");
  const urls: URL[] = [];
  for (const [index, entry] of entries.entries()) {
    const url = URL.canParse(entry) ? new URL(entry) : null;
    if (url === null || url.protocol !== "https:") {
      return Result.err(
        new WebhookConfigError({
          entry: index + 1,
          message: `OPENRCS_WEBHOOK_URLS entry ${index + 1} is not an absolute https URL, so no webhooks are sent. Fix the entry and restart openrcs; syncing is not affected.`,
        }),
      );
    }
    urls.push(url);
  }
  return Result.ok(urls);
};

const isRetryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** One URL, with retries. Resolves when done; never rejects. */
const deliver = async (deps: WebhookDeps, config: WebhookConfig, index: number, url: URL, body: string): Promise<void> => {
  const log = deps.log ?? defaultLog;
  const label = `webhook ${index + 1} of ${deps.urls.length}`;
  const attempts = config.retryDelaysMs.length + 1;
  let last = "no attempt";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await Clock.sleep(deps.clock, config.retryDelaysMs[attempt - 1] ?? 0);
    const controller = new AbortController();
    const timer = deps.clock.setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const status = await deps.post(url, body, controller.signal);
      if (status >= 200 && status < 300) return;
      last = `HTTP ${status}`;
      if (!isRetryable(status)) break;
    } catch (error: unknown) {
      last = controller.signal.aborted
        ? `no answer within ${config.timeoutMs} ms`
        : error instanceof Error
          ? `${error.name}${"code" in error && typeof error.code === "string" ? ` ${error.code}` : ""}`
          : "network error";
    } finally {
      deps.clock.clearTimeout(timer);
    }
  }
  log(`${label}: delivery failed after ${attempts} attempts (last: ${last}). This alert is dropped; the message stays stored in openrcs.`);
};

const create = (deps: WebhookDeps): WebhookNotifier => {
  const config = deps.config ?? WEBHOOKS;
  const log = deps.log ?? defaultLog;
  /** Per user: message id -> sent time, for messages inside the window. Absent until the first scan. */
  const seen = new Map<string, Map<string, number>>();
  const pending = new Map<string, { latest: IncomingMessageRef; timer: ReturnType<Clock["setTimeout"]> }>();

  const fire = (key: string): void => {
    const entry = pending.get(key);
    if (entry === undefined) return;
    pending.delete(key);
    const payload: MessageReceivedPayload = {
      event: "message.received",
      conversation_id: entry.latest.conversationId,
      message_id: entry.latest.messageId,
      sent_at: new Date(entry.latest.timestampMs).toISOString(),
    };
    const body = JSON.stringify(payload);
    for (const [index, url] of deps.urls.entries()) void deliver(deps, config, index, url, body);
  };

  const schedule = (userId: string, ref: IncomingMessageRef): void => {
    const key = `${userId}\u0000${ref.conversationId}`;
    const entry = pending.get(key);
    if (entry !== undefined) {
      if (ref.timestampMs >= entry.latest.timestampMs) entry.latest = ref;
      return;
    }
    pending.set(key, { latest: ref, timer: deps.clock.setTimeout(() => fire(key), config.debounceMs) });
  };

  const observe = (userId: string, recent: readonly IncomingMessageRef[]): void => {
    const cutoff = deps.clock.now().getTime() - config.windowMs;
    const known = seen.get(userId);
    const fresh = recent.filter((ref) => ref.timestampMs >= cutoff && !ref.messageId.startsWith("tmp_"));
    if (known === undefined) {
      seen.set(userId, new Map(fresh.map((ref) => [ref.messageId, ref.timestampMs])));
      return;
    }
    for (const [id, ts] of known) if (ts < cutoff) known.delete(id);
    for (const ref of fresh) {
      if (known.has(ref.messageId)) continue;
      known.set(ref.messageId, ref.timestampMs);
      if (deps.urls.length > 0) schedule(userId, ref);
    }
  };

  const scan = async (db: Database, userId: string): Promise<void> => {
    const recent = await Store.recentIncoming(db, userId, deps.clock.now().getTime() - config.windowMs);
    if (recent.isErr()) {
      log(`scan for user ${userId} failed: ${describeForLog(recent.error)}. New texts in this window may not be alerted.`);
      return;
    }
    observe(userId, recent.value);
  };

  const stop = (): void => {
    for (const entry of pending.values()) deps.clock.clearTimeout(entry.timer);
    pending.clear();
  };

  return { scan, observe, stop };
};

/** node:https POST with a JSON body. Reads and discards at most 4 KB of the answer; follows no redirects. */
const httpsPost: WebhookPost = (url, body, signal) =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === "" ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "openrcs" },
        signal,
      },
      (incoming) => {
        let size = 0;
        incoming.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4096) incoming.destroy();
        });
        const finish = () => resolve(incoming.statusCode ?? 502);
        incoming.on("end", finish);
        incoming.on("close", finish);
        incoming.on("error", reject);
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });

export const Webhooks = {
  parseUrls,
  create,
  httpsPost,
  /** From OPENRCS_WEBHOOK_URLS; null (after logging why) when none are configured or the setting is invalid. */
  fromEnv: (): WebhookNotifier | null => {
    const parsed = parseUrls(process.env.OPENRCS_WEBHOOK_URLS);
    if (parsed.isErr()) {
      defaultLog(parsed.error.message);
      return null;
    }
    if (parsed.value.length === 0) return null;
    console.info(`[rcs:webhook] alerting ${parsed.value.length} webhook(s) on new incoming texts`);
    return create({ urls: parsed.value, post: httpsPost, clock: Clock.real });
  },
} as const;
