/**
 * The Worker under test. Bots live at module scope and are shared by every
 * request of the isolate, as in the README; `?bot=` picks one per test.
 */
import { Bot } from "../../src/core/bot.js";
import { InputFile } from "../../src/core/files.js";
import { MemorySessionStorage } from "../../src/core/memory-session-storage.js";
import { S3SessionStorage } from "../../src/core/s3-session-storage.js";
import { createSession } from "../../src/core/session.js";
import { webhookCallback } from "../../src/core/webhook.js";

type Env = { API_ROOT: string };
type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };

const bots = new Map<string, Bot>();

function createBot(name: string, env: Env): Bot {
  // No `fetch` option: the runtime's own `fetch` is part of what is tested.
  const bot = new Bot("123:ABC", { apiRoot: env.API_ROOT, maxRetries: 0 });
  const store = name.startsWith("s3")
    ? new S3SessionStorage({
        bucket: "bucket",
        region: "auto",
        endpoint: env.API_ROOT,
        credentials: { accessKeyId: "id", secretAccessKey: "secret" },
      })
    : new MemorySessionStorage();
  const session = createSession<{ n: number }>({ store, initial: () => ({ n: 0 }) });
  bot.use(session);
  bot.command("upload", (ctx) =>
    ctx.api.sendDocument({
      chat_id: 5,
      document: new InputFile(new TextEncoder().encode("file bytes"), { filename: "a.txt" }),
    })
  );
  bot.on("message", async (ctx) => {
    const n = ++session.get(ctx).data.n;
    await ctx.reply({ text: `${ctx.message?.text} ${n}` });
    await ctx.api.sendChatAction({ chat_id: 5, action: "typing" });
  });
  // Fail loud: the webhook answers 500 instead of hiding the error behind a 200.
  bot.catch((err) => {
    throw err;
  });
  return bot;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const name = url.searchParams.get("bot") ?? "default";
    const bot = bots.get(name) ?? createBot(name, env);
    bots.set(name, bot);
    if (url.pathname === "/cancelled") {
      // End the request while the update is waiting for an API call: Workers
      // then cancels the update. `/held` answers once that call has arrived.
      void webhookCallback(bot, { allowUnauthenticated: true })(request);
      await (await fetch(`${env.API_ROOT}/held`)).text();
      return new Response(null, { status: 200 });
    }
    return webhookCallback(bot, {
      allowUnauthenticated: true,
      ...(url.pathname === "/wait-until"
        ? { waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise) }
        : {}),
    })(request);
  },
};
