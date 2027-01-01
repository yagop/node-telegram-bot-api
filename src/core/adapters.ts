/**
 * Framework webhook adapters.
 *
 * These live in core because they bridge the pure `(Request) => Promise<Response>`
 * webhook callback onto the shapes popular frameworks expose - without dragging in
 * a single `node:*` import. The `(req, res)` Node-style handler types its arguments
 * STRUCTURALLY (a minimal duck-typed shape), so `node:http`, Express, Connect and
 * Next.js are never dependencies and core stays runtime-agnostic.
 *
 * - `nextAppWebhook`     - Next.js App Router (`export const POST = nextAppWebhook(bot)`);
 *                          the core callback verbatim, since the App Router speaks Web `Request`/`Response`.
 * - `nodeFrameworkWebhook` - an `(req, res)` handler for Express / Connect / Next.js Pages API.
 * - `registerExpressWebhook` - registers the `(req, res)` handler on an existing Express app.
 * - `nextPagesWebhook`   - alias of `nodeFrameworkWebhook` (Next.js Pages API).
 */

import type { Bot } from "./bot.js";
import { debug } from "./debug.js";
import { TelegramBotError } from "./errors.js";
import { type WebhookOptions, webhookCallback } from "./webhook.js";

const log = debug("webhook");

/**
 * Default cap on a raw request body. Our own choice: Telegram documents no maximum
 * `Update` size, but its open-source server (tdlib/telegram-bot-api) does not queue
 * one over 512 KiB. Far above that on purpose: a rejected update is retried, holds
 * back the later ones of the same chat, and is lost when it expires.
 */
const DEFAULT_MAX_BODY_BYTES = 256 * 1024 * 1024;

/** Options of the `(req, res)` webhook handlers, which read the request body themselves. */
export interface NodeWebhookOptions extends WebhookOptions {
  /**
   * Largest raw request body to accept, in bytes; a larger one gets a 400. Default
   * 256 MiB; `Infinity` removes the limit. Lower it when `allowUnauthenticated` is
   * set: without a secret token, any caller can make the bot buffer a body.
   *
   * Not applied when an upstream parser already read the body (`req.body` is set):
   * the limit of that parser applies, e.g. 100 KB for `express.json()`.
   */
  maxBodyBytes?: number;
}

/**
 * Minimal structural shape of a Node-style request (Express / Connect / Node http).
 * Typed here so core never imports `node:http`.
 */
export interface NodeLikeRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  /**
   * A body a parser may have already populated (e.g. Express's `express.json()`,
   * which leaves a parsed object and *consumes* the stream). When present it is
   * used directly; otherwise the raw stream below is drained. See {@link readBody}.
   */
  body?: unknown;
  [Symbol.asyncIterator](): AsyncIterableIterator<string | Uint8Array>;
}

/** Minimal structural shape of a Node-style response. */
export interface NodeLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

/**
 * Next.js App Router handler. The App Router speaks Web `Request`/`Response`
 * natively, so this is the core `webhookCallback` verbatim:
 *
 * ```ts
 * export const POST = nextAppWebhook(bot);
 * ```
 */
export function nextAppWebhook(
  bot: Bot,
  options?: WebhookOptions
): (request: Request) => Promise<Response> {
  return webhookCallback(bot, options);
}

/** Bytes pass through, a string is encoded, and anything else (a parsed object) is stringified. */
function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  return new TextEncoder().encode(typeof data === "string" ? data : JSON.stringify(data));
}

/**
 * Yield the request body as bytes. Prefers a pre-parsed `req.body` (the upstream
 * parser already consumed the stream), otherwise forwards the raw stream.
 *
 * Throws if the raw stream is larger than `maxBytes`, but only after draining it:
 * leaving the loop early would destroy the socket before the response is sent.
 */
async function* readBody(req: NodeLikeRequest, maxBytes: number): AsyncGenerator<Uint8Array> {
  if (req.body !== undefined && req.body !== null) {
    yield toBytes(req.body);
    return;
  }
  let size = 0;
  for await (const chunk of req) {
    const bytes = toBytes(chunk);
    size += bytes.length;
    if (size <= maxBytes) {
      yield bytes;
    }
  }
  if (size > maxBytes) {
    throw new Error(`request body is larger than ${maxBytes} bytes`);
  }
}

/**
 * Build the Web `Request` for a Node-style request. The body is lazy: with
 * `highWaterMark: 0` the stream reads `req` only when the callback parses it, so a
 * request with a bad method or secret is rejected before its body is buffered.
 */
function toRequest(req: NodeLikeRequest, maxBodyBytes: number): Request {
  // Copy single-value headers into a Web `Headers`. Array-valued headers
  // (rare for webhook requests) are joined per the HTTP convention.
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }

  const method = req.method ?? "POST";
  const init: RequestInit & { duplex: "half" } = { method, headers, duplex: "half" };
  // Node's `Request` throws on a GET/HEAD with a body, even an empty string.
  if (method !== "GET" && method !== "HEAD") {
    const chunks = readBody(req, maxBodyBytes);
    init.body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await chunks.next();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        },
      },
      { highWaterMark: 0 }
    );
  }
  return new Request(`http://localhost${req.url ?? "/"}`, init);
}

/**
 * An `(req, res) => Promise<void>` handler for Express / Connect / Next.js Pages
 * API. Builds a Web `Request`, runs the core callback, and writes the Web
 * `Response` back onto `res`.
 *
 * Body source: if a parser already populated `req.body` (e.g. `express.json()`,
 * which also *consumes* the stream) it is used directly; otherwise the raw stream
 * is drained, up to `maxBodyBytes`. This works whether or not a body parser ran upstream -
 * draining unconditionally would yield an empty body behind a global `express.json()`.
 *
 * A failed request never rejects the returned promise: Express 4 ignores it, so a
 * rejection (e.g. a client that disconnects mid-body) would crash the process.
 */
export function nodeFrameworkWebhook(
  bot: Bot,
  options?: NodeWebhookOptions
): (req: NodeLikeRequest, res: NodeLikeResponse) => Promise<void> {
  const handle = webhookCallback(bot, options);
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  // Negated so that NaN is refused too: every comparison with it is false.
  if (!(maxBodyBytes > 0)) {
    throw new TelegramBotError("Invalid `maxBodyBytes`: must be a number greater than 0.", {
      code: "EPARAM",
    });
  }

  return async function nodeHandler(req: NodeLikeRequest, res: NodeLikeResponse): Promise<void> {
    let response: Response;
    try {
      response = await handle(toRequest(req, maxBodyBytes));
    } catch (err) {
      log("handler error: %s", String(err));
      response = new Response("Internal Server Error", { status: 500 });
    }
    res.statusCode = response.status;
    res.end(await response.text());
  };
}

/**
 * Register the webhook route on an already-instantiated Express app. `app` is
 * typed structurally so Express is never a dependency:
 *
 * ```ts
 * registerExpressWebhook(bot, app, { path: "/telegram", secretToken });
 * ```
 */
export function registerExpressWebhook(
  bot: Bot,
  app: {
    post(path: string, handler: (req: NodeLikeRequest, res: NodeLikeResponse) => unknown): unknown;
  },
  options: NodeWebhookOptions & { path: string }
): void {
  app.post(options.path, nodeFrameworkWebhook(bot, options));
}

/** Next.js Pages API uses the same `(req, res)` handler. */
export const nextPagesWebhook = nodeFrameworkWebhook;
