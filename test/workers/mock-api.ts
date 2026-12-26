/** A local stand-in for the Bot API and S3, so the suite needs no network or token. */
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Call = { method: string; contentType: string; body: string };

/** A call the mock received but has not answered. */
export type Held = { arrived: Promise<void>; release(): void };

const ME = { id: 1, is_bot: true, first_name: "B", username: "testbot" };

export async function startMockApi() {
  let calls: Call[] = [];
  let watchers: Array<() => void> = [];
  let held: { method: string; arrive(): void; gate: Promise<void>; arrived: Promise<void> } | undefined;
  const objects = new Map<string, string>();

  const reply = (res: ServerResponse, result: unknown) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result }));
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const path = req.url ?? "";
    if (path === "/held") {
      await held?.arrived;
      res.end();
      return;
    }
    if (path.startsWith("/bucket/")) {
      if (req.method === "PUT") objects.set(path, body);
      const stored = objects.get(path);
      res.statusCode = stored === undefined ? 404 : 200;
      res.end(req.method === "GET" ? stored : undefined);
      return;
    }
    const method = path.slice(path.lastIndexOf("/") + 1);
    calls.push({ method, contentType: req.headers["content-type"] ?? "", body });
    for (const wake of watchers.splice(0)) wake();
    if (held?.method === method) {
      const { arrive, gate } = held;
      held.method = ""; // only the first such call is held
      arrive();
      await gate;
    }
    reply(res, method === "getMe" ? ME : true);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    reset(): void {
      calls = [];
      watchers = [];
      held = undefined;
    },
    calls: (method: string): Call[] => calls.filter((c) => c.method === method),
    texts: (): Array<string | null> =>
      calls.filter((c) => c.method === "sendMessage").map((c) => new URLSearchParams(c.body).get("text")),
    /** Leave the next call to `method` unanswered until `release()`. */
    hold(method: string): Held {
      let arrive!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      held = { method, arrive, gate, arrived };
      return { arrived, release };
    },
    /** Resolves once a call to `method` has been received. */
    async received(method: string): Promise<void> {
      while (!calls.some((c) => c.method === method)) {
        await new Promise<void>((resolve) => watchers.push(resolve));
      }
    },
    close(): void {
      server.closeAllConnections();
      server.close();
    },
  };
}
