import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Bot } from "../../src/core/bot.js";
import { createKeyLock, createSetupMemo } from "../../src/core/shared-promise.js";

// What Cloudflare Workers does to a promise whose request was cancelled: none of
// the creator's own callbacks run, and whoever awaits it gets this rejection.
const GONE = "This promise was created by a request that has since ended";

/** A setup run that was cancelled: the handlers passed to `then` never run. */
function abandonedRun(): Promise<void> {
  return { then: () => Promise.reject(new Error(GONE)) } as unknown as Promise<void>;
}

describe("createSetupMemo", () => {
  test("shares one run between concurrent and later calls", async () => {
    let runs = 0;
    const memo = createSetupMemo(async () => {
      runs += 1;
    });
    await Promise.all([memo.run(), memo.run()]);
    await memo.run();
    assert.equal(runs, 1);
  });

  test("a real failure reaches every waiter without a retry, and is not cached", async () => {
    let runs = 0;
    const memo = createSetupMemo(async () => {
      runs += 1;
      if (runs === 1) throw new Error("boom");
    });
    const results = await Promise.allSettled([memo.run(), memo.run()]);
    assert.deepEqual(
      results.map((r) => r.status),
      ["rejected", "rejected"]
    );
    assert.equal(runs, 1);
    await memo.run();
    assert.equal(runs, 2);
  });

  test("a run abandoned by a cancelled request is replaced once, for all waiters", async () => {
    let runs = 0;
    const memo = createSetupMemo(() => {
      runs += 1;
      return runs === 1 ? abandonedRun() : Promise.resolve();
    });
    await Promise.all([memo.run(), memo.run(), memo.run()]);
    assert.equal(runs, 2);
  });
});

describe("createKeyLock", () => {
  test("runs work for one key in order", async () => {
    const lock = createKeyLock();
    const log: string[] = [];
    const work = (name: string) => async () => {
      log.push(`${name} start`);
      await Promise.resolve();
      log.push(`${name} end`);
    };
    await Promise.all([lock("k", work("a")), lock("k", work("b"))]);
    assert.deepEqual(log, ["a start", "a end", "b start", "b end"]);
  });

  test("a holder whose request was cancelled does not block the key", async () => {
    const dead = Promise.reject<void>(new Error(GONE));
    dead.catch(() => {}); // not an unhandled rejection of this test
    const tails = new Map([["k", dead]]);
    const lock = createKeyLock(tails);
    assert.deepEqual(
      await Promise.all([lock("k", async () => "first"), lock("k", async () => "second")]),
      ["first", "second"]
    );
    assert.equal(tails.size, 0);
  });
});

describe("Bot after a cancelled init()", () => {
  test("the update that finds the abandoned init is still handled", async () => {
    const me = { id: 1, is_bot: true, first_name: "B", username: "testbot" };
    const fetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: me }))) as unknown as typeof globalThis.fetch;
    const bot = new Bot("123:ABC", { fetch });
    // Only the first setup run is cancelled; later ones are the bot's own.
    const internals = bot as unknown as { runSetup(): Promise<void> };
    const realSetup = internals.runSetup;
    internals.runSetup = () => {
      internals.runSetup = realSetup;
      return abandonedRun();
    };
    const errors: unknown[] = [];
    bot.catch((err) => errors.push(err));
    const seen: Array<string | undefined> = [];
    bot.on("message", (ctx) => {
      seen.push(ctx.me?.username);
    });
    await bot.handleUpdate({
      update_id: 1,
      message: { message_id: 1, date: 0, chat: { id: 5, type: "private" }, text: "hi" },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(seen, ["testbot"]);
  });
});
