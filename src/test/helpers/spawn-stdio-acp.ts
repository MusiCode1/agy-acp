import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import type { SyntheticHubFixtureServer } from "../../hub/fixture/SyntheticHubFixtureServer.js";

export function ndjsonLine(method: string, id: number, params: unknown): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
}

export async function runStdioAcceptance(options: {
  repoRoot: string;
  hubWsUrl: string;
  fixture: SyntheticHubFixtureServer;
  exitTimeoutMs?: number;
  wsIdleTimeoutMs?: number;
}): Promise<{ lines: string[]; exitCode: number }> {
  const exitTimeoutMs = options.exitTimeoutMs ?? 15_000;
  const wsIdleTimeoutMs = options.wsIdleTimeoutMs ?? 5_000;
  const entry = join(options.repoRoot, "dist/cli/stdio-acp-server.js");
  const proc: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [entry, "--synthetic-hub", `--hub-ws-url=${options.hubWsUrl}`],
    { stdio: ["pipe", "pipe", "pipe"] }
  );

  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (c) => {
    stderr += c;
  });

  const lines: string[] = [];
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      lines.push(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  });

  try {
    const write = (s: string) => {
      proc.stdin.write(s);
    };

    write(ndjsonLine("initialize", 1, { protocolVersion: 1 }));
    await waitForJsonId(lines, 1, 8000);

    write(
      ndjsonLine("session/new", 2, {
        cwd: "/tmp/spawn-a",
        mcpServers: [],
      })
    );
    write(
      ndjsonLine("session/new", 3, {
        cwd: "/tmp/spawn-b",
        mcpServers: [],
      })
    );

    const s2 = await waitForJsonId(lines, 2, 5000);
    const s3 = await waitForJsonId(lines, 3, 5000);
    const sessionA = (s2.result as { sessionId?: string }).sessionId;
    const sessionB = (s3.result as { sessionId?: string }).sessionId;
    if (!sessionA || !sessionB) throw new Error("session/new missing sessionId");

    write(
      ndjsonLine("session/prompt", 4, {
        sessionId: sessionA,
        prompt: [{ type: "text", text: "spawn-smoke" }],
      })
    );
    await waitForJsonId(lines, 4, 8000);

    const exitCode = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`subprocess did not exit within ${exitTimeoutMs}ms; stderr=${stderr}`));
      }, exitTimeoutMs);
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (signal) {
          reject(new Error(`subprocess exited via signal ${signal}; stderr=${stderr}`));
          return;
        }
        resolve(code ?? 0);
      });
      proc.stdin.end();
    });

    await options.fixture.waitForConnectionsClosed(wsIdleTimeoutMs);

    return { lines, exitCode };
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
  }
}

async function waitForJsonId(
  lines: string[],
  id: number,
  timeoutMs: number
): Promise<{ result?: unknown; error?: unknown }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const line of lines) {
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
        if (msg.id === id) return msg;
      } catch {
        /* skip */
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout waiting for json-RPC id=${id}`);
}