import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { type NodeLikeRequest, type NodeLikeResponse, nodeFrameworkWebhook } from "../../src/core/adapters.js";
import type { Bot } from "../../src/core/bot.js";
import type { Update } from "../../src/types/index.js";

/** A fake Bot recording the updates handleUpdate receives. */
function fakeBot() {
  const received: Update[] = [];
  const bot = {
    handleUpdate: async (update: Update) => {
      received.push(update);
    },
  } as unknown as Bot;
  return { bot, received };
}

const UPDATE = { update_id: 7, message: { message_id: 1 } };

/** Build a NodeLike request whose raw stream yields `chunks` and whose `body` is `pre`. */
function fakeReq(opts: { body?: unknown; chunks?: Array<string | Uint8Array> } = {}): NodeLikeRequest {
  return {
    method: "POST",
    url: "/hook",
    headers: { "content-type": "application/json" },
    body: opts.body,
    async *[Symbol.asyncIterator]() {
      for (const c of opts.chunks ?? []) yield c;
    },
  };
}

/** A fake response capturing the status and body written by the adapter. */
function fakeRes() {
  const res = {
    statusCode: 0,
    body: undefined as string | undefined,
    setHeader() {},
    end(chunk?: string) {
      this.body = chunk;
    },
  };
  return res as NodeLikeResponse & { body?: string };
}

describe("nodeFrameworkWebhook body source", () => {
  test("uses a pre-parsed object body (stream already consumed by a parser)", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    // req.body is the parsed object; the raw stream is empty (a parser drained it).
    await handle(fakeReq({ body: UPDATE, chunks: [] }), fakeRes());
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0]!.update_id, 7);
  });

  test("uses a pre-parsed string body verbatim", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    await handle(fakeReq({ body: JSON.stringify(UPDATE) }), fakeRes());
    assert.strictEqual(received[0]!.update_id, 7);
  });

  test("decodes a pre-parsed Uint8Array/Buffer body", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const bytes = new TextEncoder().encode(JSON.stringify(UPDATE));
    await handle(fakeReq({ body: bytes }), fakeRes());
    assert.strictEqual(received[0]!.update_id, 7);
  });

  test("falls back to draining the raw stream when no body is set", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const bytes = new TextEncoder().encode(JSON.stringify(UPDATE));
    await handle(fakeReq({ chunks: [bytes] }), fakeRes());
    assert.strictEqual(received[0]!.update_id, 7);
  });

  test("enforces the secret token through the adapter", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { secretToken: "s" });
    const res = fakeRes();
    // No secret header -> the core callback rejects with 401.
    await handle(fakeReq({ body: UPDATE }), res);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(received.length, 0);
  });
});

describe("nodeFrameworkWebhook method", () => {
  // Node's `Request` throws on a GET/HEAD with a body, so these used to reject.
  for (const method of ["GET", "HEAD", "PUT"]) {
    test(`${method} -> 405`, async () => {
      const { bot, received } = fakeBot();
      const handle = nodeFrameworkWebhook(bot, { secretToken: "s" });
      const res = fakeRes();
      await handle({ ...fakeReq(), method }, res);
      assert.strictEqual(res.statusCode, 405);
      assert.strictEqual(res.body, "Method Not Allowed");
      assert.strictEqual(received.length, 0);
    });
  }

  test("GET with a pre-parsed body -> 405", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const res = fakeRes();
    // Express 4's `express.json()` sets `req.body = {}` on a GET.
    await handle({ ...fakeReq({ body: {} }), method: "GET" }, res);
    assert.strictEqual(res.statusCode, 405);
    assert.strictEqual(received.length, 0);
  });

  test("a missing method is still treated as POST", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const res = fakeRes();
    await handle({ ...fakeReq({ body: UPDATE }), method: undefined }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(received.length, 1);
  });
});

describe("nodeFrameworkWebhook hostile requests", () => {
  /** Replace the raw stream of a request with `stream`. */
  function withStream(stream: () => AsyncGenerator<string | Uint8Array>): NodeLikeRequest {
    return { ...fakeReq(), [Symbol.asyncIterator]: stream };
  }

  for (const [name, method, status] of [
    ["a bad secret", "POST", 401],
    ["a bad method", "PUT", 405],
  ] as const) {
    test(`${name} -> ${status} without reading the body`, async () => {
      const { bot } = fakeBot();
      const handle = nodeFrameworkWebhook(bot, { secretToken: "s" });
      const res = fakeRes();
      let reads = 0;
      const req = withStream(async function* () {
        reads++;
        yield "{}";
      });
      await handle({ ...req, method }, res);
      assert.strictEqual(res.statusCode, status);
      assert.strictEqual(reads, 0);
    });
  }

  test("a client that disconnects mid-body does not reject the handler", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const res = fakeRes();
    const req = withStream(async function* () {
      yield '{"update_id":';
      throw new Error("aborted");
    });
    await handle(req, res); // Express 4 ignores this promise: a rejection kills the process
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(received.length, 0);
  });

  test("a request that cannot become a Web Request -> 500, not a rejection", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const res = fakeRes();
    await handle({ ...fakeReq(), headers: { "bad name": "x" } }, res);
    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(received.length, 0);
  });

  test("maxBodyBytes is inclusive, and counts bytes", async () => {
    const text = '{"update_id":7,"x":"\u00f1"}'; // one 2-byte character
    const bytes = new TextEncoder().encode(text);
    // The byte chunks cut that character in half; the string chunk counts as UTF-8.
    for (const chunks of [[bytes.slice(0, -3), bytes.slice(-3)], [text]]) {
      for (const [maxBodyBytes, status] of [
        [bytes.length, 200],
        [bytes.length - 1, 400],
        [Infinity, 200],
      ] as const) {
        const { bot, received } = fakeBot();
        const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true, maxBodyBytes });
        const res = fakeRes();
        await handle(fakeReq({ chunks }), res);
        assert.strictEqual(res.statusCode, status);
        const want = status === 200 ? [JSON.parse(text)] : [];
        assert.deepStrictEqual(received, want);
      }
    }
  });

  test("an invalid maxBodyBytes throws at setup", () => {
    for (const maxBodyBytes of [0, -1, NaN]) {
      assert.throws(
        () => nodeFrameworkWebhook(fakeBot().bot, { secretToken: "s", maxBodyBytes }),
        { code: "EPARAM" },
      );
    }
  });

  test("a raw body over the default 256 MiB -> 400, drained but not dispatched", async () => {
    const { bot, received } = fakeBot();
    const handle = nodeFrameworkWebhook(bot, { allowUnauthenticated: true });
    const res = fakeRes();
    const mib = new Uint8Array(1024 * 1024).fill(0x20); // valid JSON whitespace
    let drained = false;
    const req = withStream(async function* () {
      for (let i = 0; i < 257; i++) yield mib;
      yield JSON.stringify(UPDATE);
      drained = true;
    });
    await handle(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(drained, true);
    assert.strictEqual(received.length, 0);
  });
});
