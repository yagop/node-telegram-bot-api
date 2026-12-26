import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { startMockApi } from "./mock-api.js";
import { startWorker } from "./workerd.js";

// The oldest date the README supports, and a recent one.
for (const date of ["2024-10-14", "2026-12-01"]) {
  describe(`Cloudflare Workers, compatibility_date ${date}`, () => {
    let api: Awaited<ReturnType<typeof startMockApi>>;
    let worker: Awaited<ReturnType<typeof startWorker>>;

    before(async () => {
      api = await startMockApi();
      worker = await startWorker(date, api.url);
    });
    after(async () => {
      await worker?.stop();
      api?.close();
    });
    beforeEach(() => api.reset());

    test("replies through the runtime's own fetch", async () => {
      assert.equal(await worker.send("/", "reply", "hi"), 200);
      assert.deepEqual(api.texts(), ["hi 1"]);
    });

    test("uploads a file", async () => {
      assert.equal(await worker.send("/", "upload", "/upload"), 200);
      const [call] = api.calls("sendDocument");
      assert.match(call?.contentType ?? "", /^multipart\/form-data/);
      assert.match(call?.body ?? "", /file bytes/);
    });

    test("S3 sessions persist between updates", async () => {
      assert.equal(await worker.send("/", "s3", "a"), 200);
      assert.equal(await worker.send("/", "s3", "b"), 200);
      assert.deepEqual(api.texts(), ["a 1", "b 2"]);
    });

    test("concurrent updates for one chat share init() and run in turn", async () => {
      const statuses = await Promise.all(["a", "b", "c"].map((t) => worker.send("/", "turns", t)));
      assert.deepEqual(statuses, [200, 200, 200]);
      assert.equal(api.calls("getMe").length, 1);
      assert.deepEqual(api.texts().map((t) => t?.slice(-1)), ["1", "2", "3"]);
    });

    test("waitUntil keeps the handler running after the 200", async () => {
      const held = api.hold("sendMessage");
      assert.equal(await worker.send("/wait-until", "wait", "a"), 200);
      await held.arrived;
      held.release();
      await api.received("sendChatAction"); // the handler's next step
    });

    test("a request cancelled during init() does not break later updates", async () => {
      api.hold("getMe");
      assert.equal(await worker.send("/cancelled", "init", "lost"), 200);
      const statuses = await Promise.all(["a", "b"].map((t) => worker.send("/", "init", t)));
      assert.deepEqual(statuses, [200, 200]);
      assert.deepEqual(api.texts().map((t) => t?.slice(-1)), ["1", "2"]);
    });

    test("a request cancelled inside a handler does not block its chat", async () => {
      assert.equal(await worker.send("/", "lock", "warm"), 200);
      api.reset();
      api.hold("sendMessage");
      assert.equal(await worker.send("/cancelled", "lock", "lost"), 200);
      const statuses = await Promise.all(["a", "b"].map((t) => worker.send("/", "lock", t)));
      assert.deepEqual(statuses, [200, 200]);
      // "lost" never flushed its session, so counting resumes from "warm".
      assert.deepEqual(api.texts().slice(1).map((t) => t?.slice(-1)), ["2", "3"]);
    });
  });
}
