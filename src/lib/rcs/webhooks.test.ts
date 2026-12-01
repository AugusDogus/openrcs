import { afterEach, describe, expect, test } from "bun:test";
import type { PlainMessage } from "@/lib/gm/message";
import { Clock } from "@/lib/gm/clock";
import type { IncomingMessageRef } from "./store";
import { Store } from "./store";
import { RcsTesting, type RcsTestEnv } from "./testing";
import { Webhooks, type WebhookConfig, type WebhookNotifier, type WebhookPost } from "./webhooks";

const SECRET_URL = new URL("https://relay.example/v1/hooks/abc/task/SECRET-TOKEN");
const OTHER_URL = new URL("https://other.example/hook");

const config: WebhookConfig = { debounceMs: 30, windowMs: 60 * 60_000, timeoutMs: 40, retryDelaysMs: [1, 1, 1] };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Call = { url: string; body: unknown };

/** A notifier whose POSTs are recorded and answered by `answer` (status, or throw). */
const harness = (answer: (attempt: number, url: URL, signal: AbortSignal) => Promise<number> = async () => 204, urls = [SECRET_URL]) => {
  const calls: Call[] = [];
  const logs: string[] = [];
  const post: WebhookPost = (url, body, signal) => {
    calls.push({ url: url.href, body: JSON.parse(body) });
    return answer(calls.length, url, signal);
  };
  const notifier = Webhooks.create({ urls, post, clock: Clock.real, config, log: (text) => logs.push(text) });
  notifiers.push(notifier);
  return { notifier, calls, logs };
};

const notifiers: WebhookNotifier[] = [];
afterEach(() => {
  for (const n of notifiers.splice(0)) n.stop();
});

const ref = (messageId: string, conversationId = "16", agoMs = 1_000): IncomingMessageRef => ({
  messageId,
  conversationId,
  timestampMs: Date.now() - agoMs,
});

describe("Webhooks.create", () => {
  test("the first scan only records what is stored; a later new message is posted once, after the debounce, ids only", async () => {
    const { notifier, calls } = harness();
    const before = ref("1", "16", 5_000);
    notifier.observe("u", [before]);
    const photo = ref("2", "16", 2_000);
    const text = ref("3", "16", 1_000);
    notifier.observe("u", [before, photo]);
    await wait(10);
    expect(calls).toHaveLength(0);
    notifier.observe("u", [before, photo, text]);
    await wait(60);
    expect(calls).toEqual([
      {
        url: SECRET_URL.href,
        body: { event: "message.received", conversation_id: "16", message_id: "3", sent_at: new Date(text.timestampMs).toISOString() },
      },
    ]);
    notifier.observe("u", [before, photo, text]);
    await wait(60);
    expect(calls).toHaveLength(1);
  });

  test("each conversation and each URL gets its own POST", async () => {
    const { notifier, calls } = harness(async () => 200, [SECRET_URL, OTHER_URL]);
    notifier.observe("u", []);
    notifier.observe("u", [ref("1", "6"), ref("2", "16")]);
    await wait(60);
    expect(calls.map((c) => `${c.url} ${(c.body as { conversation_id: string }).conversation_id}`).sort()).toEqual([
      `${OTHER_URL.href} 16`,
      `${OTHER_URL.href} 6`,
      `${SECRET_URL.href} 16`,
      `${SECRET_URL.href} 6`,
    ]);
  });

  test("ignores messages older than the window and temp ids", async () => {
    const { notifier, calls } = harness();
    notifier.observe("u", []);
    notifier.observe("u", [ref("old", "16", config.windowMs + 1_000), ref("tmp_000000000001", "16")]);
    await wait(60);
    expect(calls).toHaveLength(0);
  });

  test("retries 5xx and network errors with backoff, then stops on success", async () => {
    const answers: (() => Promise<number>)[] = [
      async () => 503,
      async () => {
        throw Object.assign(new Error("connect failed"), { code: "ECONNRESET" });
      },
      async () => 202,
    ];
    const { notifier, calls, logs } = harness((attempt) => (answers[attempt - 1] ?? (async () => 500))());
    notifier.observe("u", []);
    notifier.observe("u", [ref("1")]);
    await wait(80);
    expect(calls).toHaveLength(3);
    expect(logs).toEqual([]);
  });

  test("a 4xx is not retried; failures are logged without the URL", async () => {
    const { notifier, calls, logs } = harness(async () => 404);
    notifier.observe("u", []);
    notifier.observe("u", [ref("1")]);
    await wait(60);
    expect(calls).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("webhook 1 of 1");
    expect(logs[0]).toContain("HTTP 404");
    expect(logs.join("\n")).not.toContain("SECRET-TOKEN");
    expect(logs.join("\n")).not.toContain("relay.example");
  });

  test("an attempt with no answer is aborted after the timeout and retried; gives up after four", async () => {
    const hang = (_attempt: number, _url: URL, signal: AbortSignal) =>
      new Promise<number>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const { notifier, calls, logs } = harness(hang);
    notifier.observe("u", []);
    notifier.observe("u", [ref("1")]);
    await wait(config.debounceMs + 4 * config.timeoutMs + 100);
    expect(calls).toHaveLength(4);
    expect(logs).toEqual([
      "webhook 1 of 1: delivery failed after 4 attempts (last: no answer within 40 ms). This alert is dropped; the message stays stored in openrcs.",
    ]);
  });
});

describe("Webhooks.parseUrls", () => {
  test("splits on commas and whitespace; empty or unset means none", () => {
    expect(Webhooks.parseUrls(` ${SECRET_URL.href},\n${OTHER_URL.href} `).unwrap().map((u) => u.href)).toEqual([SECRET_URL.href, OTHER_URL.href]);
    expect(Webhooks.parseUrls("").unwrap()).toEqual([]);
    expect(Webhooks.parseUrls(undefined).unwrap()).toEqual([]);
  });

  test("refuses anything but https, naming the entry and not the URL", () => {
    const parsed = Webhooks.parseUrls(`${SECRET_URL.href} http://plain.example/SECRET-TOKEN`);
    expect(parsed.isErr()).toBe(true);
    if (parsed.isOk()) return;
    expect(parsed.error.entry).toBe(2);
    expect(parsed.error.message).not.toContain("SECRET-TOKEN");
    expect(Webhooks.parseUrls("not a url").isErr()).toBe(true);
  });
});

describe("WebhookNotifier.scan", () => {
  let env: RcsTestEnv;
  afterEach(async () => {
    await env.cleanup();
  });

  const incoming = (messageId: string, overrides: Partial<PlainMessage> = {}): PlainMessage => ({
    messageId,
    conversationId: "6",
    timestampMs: Date.now() - 1_000,
    fromMe: false,
    senderName: "Mater",
    senderNumber: "+15550000000",
    body: "secret text",
    status: "INCOMING_COMPLETE",
    media: null,
    replyToId: null,
    reactions: [],
    tmpId: null,
    ...overrides,
  });

  test("reads stored messages: posts only incoming ones stored after the first scan", async () => {
    env = await RcsTesting.setup();
    const { notifier, calls } = harness();
    (await Store.upsertMessages(env.db, env.ctx, [incoming("100")])).unwrap();
    await notifier.scan(env.db, env.userId);
    (await Store.upsertMessages(env.db, env.ctx, [incoming("101", { fromMe: true }), incoming("102")])).unwrap();
    await notifier.scan(env.db, env.userId);
    await wait(60);
    expect(calls.map((c) => c.body)).toEqual([
      expect.objectContaining({ conversation_id: "6", message_id: "102" }),
    ]);
    expect(JSON.stringify(calls)).not.toContain("secret text");
    expect(JSON.stringify(calls)).not.toContain("Mater");
  });
});
