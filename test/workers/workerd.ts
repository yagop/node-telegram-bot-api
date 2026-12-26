/** Bundles `worker.ts` and serves it on the real Cloudflare Workers runtime. */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import workerd from "workerd";

export async function startWorker(compatibilityDate: string, apiRoot: string) {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "worker.ts")],
    target: "browser",
    format: "esm",
  });
  const dir = await mkdtemp(join(tmpdir(), "ntba-workerd-"));
  await writeFile(join(dir, "worker.js"), await built.outputs[0]!.text());
  // "internet" is where a Worker's `fetch` goes; the mock API is on localhost.
  await writeFile(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "${compatibilityDate}",
      bindings = [(name = "API_ROOT", text = "${apiRoot}")],
    )),
    (name = "internet", network = (allow = ["public", "private"])),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`
  );
  const child = spawn(workerd, ["serve", "--control-fd=1", join(dir, "config.capnp")], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  // workerd reports the port it picked as a JSON line on the control fd.
  const port = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`workerd exited early (code ${code})`)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      const match = /"event":\s*"listen".*"port":\s*(\d+)/.exec(line);
      if (match) resolve(Number(match[1]));
    });
  });

  let updateId = 0;
  return {
    /** POST a message update; resolves to the HTTP status. Fails if it hangs. */
    async send(path: string, bot: string, text: string): Promise<number> {
      updateId += 1;
      const res = await fetch(`http://127.0.0.1:${port}${path}?bot=${bot}`, {
        method: "POST",
        body: JSON.stringify({
          update_id: updateId,
          message: { message_id: updateId, date: 0, chat: { id: 5, type: "private" }, text },
        }),
        signal: AbortSignal.timeout(4000),
      });
      await res.text();
      return res.status;
    },
    async stop(): Promise<void> {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      await rm(dir, { recursive: true, force: true });
    },
  };
}
