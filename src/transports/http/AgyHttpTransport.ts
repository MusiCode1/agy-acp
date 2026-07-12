import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import type { AgyFrame, RawStreamFrame } from "../../protocol/messages.js";
import type { ProtocolTransport } from "../ProtocolTransport.js";
import type { ProtocolTransportEvents } from "../TransportEvents.js";
import { encodeConnectEnvelope, decodeConnectEnvelopeChunks } from "../connectEnvelope.js";
import { parseHttpsPortFromLog } from "../parseLogForPort.js";

const SERVICE_PATH = "/exa.language_server_pb.LanguageServerService";

// agy self-signed cert — no TLS verification, בדיוק כמו agy-http-e2e-test.mjs.
const AGENT = new https.Agent({ rejectUnauthorized: false });

export interface AgyHttpTransportOptions {
  /** default: "agy" (PATH lookup) */
  agyPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** default: tmp file זמני-ל-instance */
  logFilePath?: string;
  /** default: 5000 */
  portDiscoveryTimeoutMs?: number;
  /**
   * מועבר כ-`requestedModel` ל-StartCascade. **חובה בפועל** — אומת אמפירית:
   * StartCascade בלי requestedModel/PlanModel גורם ל-executor error
   * ("neither PlanModel nor RequestedModel specified") ברגע ה-SendUserCascadeMessage
   * הראשון (הcascade נפתח בהצלחה, אבל נכשל כשמנסים להריץ אותו).
   * default: "MODEL_PLACEHOLDER_M132" (הערך שנצפה ב-notes.md capture + agy-http-e2e-test.mjs).
   */
  model?: string;
}

type EventHandlers = {
  [K in keyof ProtocolTransportEvents]: Array<ProtocolTransportEvents[K]>;
};

function postJson(
  port: number,
  path: string,
  body: unknown
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: AGENT,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * AgyHttpTransport — spawn(agy) + HTTP client + StreamAgentStateUpdates.
 * ר' brief §3 (architecture diagram) + §4 Commit 1.
 */
export class AgyHttpTransport implements ProtocolTransport {
  readonly kind = "http";

  private readonly agyPath: string;
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly logFilePath: string;
  private readonly portDiscoveryTimeoutMs: number;
  private readonly model: string;

  private process: ChildProcess | null = null;
  private port: number | null = null;
  private streamReq: ReturnType<typeof https.request> | null = null;
  private streamBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  private readonly handlers: EventHandlers = { frame: [], raw: [], error: [], close: [] };

  /** ה-PID של תהליך ה-agy שנוצר, אם spawn הצליח. שימושי בעיקר לטסטים (זיהוי zombie ספציפי, לא system-wide). */
  get pid(): number | undefined {
    return this.process?.pid;
  }

  constructor(options: AgyHttpTransportOptions = {}) {
    this.agyPath = options.agyPath ?? "agy";
    this.cwd = options.cwd;
    this.env = options.env;
    this.logFilePath =
      options.logFilePath ?? join(tmpdir(), `agy-log-${crypto.randomUUID()}.log`);
    this.portDiscoveryTimeoutMs = options.portDiscoveryTimeoutMs ?? 5000;
    this.model = options.model ?? "MODEL_PLACEHOLDER_M132";
  }

  async start(cascadeId: string): Promise<void> {
    // 1. spawn — בלי ארגומנטים מיוחדים מעבר ל---log-file.
    const child = spawn(this.agyPath, ["--log-file", this.logFilePath], {
      cwd: this.cwd,
      env: this.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process = child;

    let spawnError: Error | null = null;
    child.on("error", (err: Error) => {
      spawnError = new Error(`[AgyHttpTransport] failed to spawn "${this.agyPath}": ${err.message}`);
      this._emitError(spawnError);
    });
    child.on("close", (code: number | null) => {
      this._emitClose(code ?? undefined);
    });

    // ⚠️ כל השלבים הבאים (port-discovery/StartCascade/openStream) עלולים לזרוק
    // *אחרי* שהתהליך כבר נוצר — אם כישלון קורה כאן, ה-process חייב להיהרג
    // לפני שהשגיאה מועברת הלאה (אחרת: zombie agy.exe, נצפה בפועל ב-calev
    // phase-verification של Commit 1 — לא רק סיכון תיאורטי מ-§6#4).
    try {
      // 2. poll logFilePath עד timeout → throw אם לא נמצא (fail-fast אם spawn עצמו נכשל, למשל ENOENT).
      this.port = await this._waitForPort(() => spawnError);

      // 3. StartCascade (unary) — זריקה אם status != 200.
      const startRes = await postJson(this.port, `${SERVICE_PATH}/StartCascade`, {
        source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
        cascadeId,
        requestedModel: this.model,
      });
      if (startRes.status !== 200) {
        throw new Error(
          `[AgyHttpTransport] StartCascade failed: status=${startRes.status} body=${startRes.body}`
        );
      }

      // 4. פתיחת StreamAgentStateUpdates *לפני* SendUserCascadeMessage הראשון —
      //    סדר-פעולות קריטי (ר' brief §4 Commit 1, נצפה אמפירית).
      await this._openStream(cascadeId);
    } catch (err) {
      await this._killProcess(child);
      throw err;
    }
  }

  private async _waitForPort(getSpawnError: () => Error | null): Promise<number> {
    const deadline = Date.now() + this.portDiscoveryTimeoutMs;
    while (Date.now() < deadline) {
      // spawn עצמו נכשל (ENOENT וכו') — לא צריך להמתין למיצוי מלא של ה-timeout.
      const spawnErr = getSpawnError();
      if (spawnErr) throw spawnErr;

      try {
        const log = await readFile(this.logFilePath, "utf8");
        const port = parseHttpsPortFromLog(log);
        if (port !== null) return port;
      } catch {
        // log file לא נוצר עדיין — ננסה שוב
      }
      await sleep(100);
    }

    const spawnErr = getSpawnError();
    if (spawnErr) throw spawnErr;

    throw new Error(
      `[AgyHttpTransport] port discovery timeout after ${this.portDiscoveryTimeoutMs}ms (log: ${this.logFilePath})`
    );
  }

  private _openStream(cascadeId: string): Promise<void> {
    if (this.port === null) {
      throw new Error("[AgyHttpTransport] _openStream called before port discovery");
    }
    const port = this.port;

    const payload = encodeConnectEnvelope({
      conversationId: cascadeId,
      subscriberId: crypto.randomUUID(),
      initialStepsPageBounds: { startIndex: -50 },
      initialGeneratorMetadatasPageBounds: { startIndex: -1 },
      initialExecutorMetadatasPageBounds: { endIndexExclusive: 0 },
    });

    return new Promise<void>((resolve, reject) => {
      let resolved = false;
      const req = https.request(
        {
          hostname: "127.0.0.1",
          port,
          path: `${SERVICE_PATH}/StreamAgentStateUpdates`,
          method: "POST",
          agent: AGENT,
          headers: {
            "Content-Type": "application/connect+json",
            "Connect-Protocol-Version": "1",
            "Content-Length": payload.length,
          },
        },
        (res) => {
          res.on("data", (chunk: Buffer) => {
            this._handleStreamChunk(chunk);
          });
          res.on("end", () => {
            this._emitClose();
          });
          res.on("error", (err: Error) => {
            this._emitError(err);
          });

          // ה-stream פעיל (headers התקבלו, response ב-"reading" state) — ממתינים
          // עוד רגע לפני resolve כדי לוודא שהחיבור באמת מאזין לפני שממשיכים
          // ל-SendUserCascadeMessage (ר' הערת-הסדר הקריטית ב-brief).
          void sleep(300).then(() => {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          });
        }
      );
      req.on("error", (err: Error) => {
        if (!resolved) {
          resolved = true;
          reject(err);
        } else {
          this._emitError(err);
        }
      });
      req.write(payload);
      req.end();
      this.streamReq = req;
    });
  }

  private _handleStreamChunk(chunk: Buffer): void {
    this.streamBuffer = Buffer.concat([this.streamBuffer, chunk]);
    const { frames, remainder } = decodeConnectEnvelopeChunks(this.streamBuffer);
    this.streamBuffer = remainder;

    for (const frameBuf of frames) {
      const raw = frameBuf.toString("utf8");
      let parsed: RawStreamFrame;
      try {
        parsed = JSON.parse(raw) as RawStreamFrame;
      } catch (err) {
        this._emitError(
          new Error(
            `[AgyHttpTransport] failed to parse stream frame JSON: ${err instanceof Error ? err.message : String(err)}`
          )
        );
        continue;
      }
      if (!parsed.update) {
        this._emitError(new Error("[AgyHttpTransport] stream frame missing .update wrapper"));
        continue;
      }
      this._emitFrame(parsed.update, raw);
      this._emitRaw({ direction: "inbound", raw, timestamp: new Date() });
    }
  }

  async send(frame: AgyFrame): Promise<void> {
    if (this.port === null) {
      throw new Error("[AgyHttpTransport] send() called before start()");
    }

    const path =
      frame.method === "SendUserCascadeMessage"
        ? `${SERVICE_PATH}/SendUserCascadeMessage`
        : frame.method === "CancelCascadeInvocation"
          ? `${SERVICE_PATH}/CancelCascadeInvocation`
          : null;

    if (path === null) {
      // StartCascade לא עובר דרך send() — הוא חלק מ-start() (ר' brief).
      throw new Error(
        `[AgyHttpTransport] send() does not support method "${frame.method}" — StartCascade is issued internally by start()`
      );
    }

    const res = await postJson(this.port, path, frame.body);
    this._emitRaw({ direction: "outbound", raw: JSON.stringify(frame.body), timestamp: new Date() });

    if (res.status !== 200) {
      throw new Error(
        `[AgyHttpTransport] ${frame.method} failed: status=${res.status} body=${res.body}`
      );
    }
  }

  async close(): Promise<void> {
    // סגור את ה-stream request
    if (this.streamReq) {
      try {
        this.streamReq.destroy();
      } catch {
        // ignore
      }
      this.streamReq = null;
    }

    const child = this.process;
    if (!child) return;
    await this._killProcess(child);
  }

  /**
   * הורג process בעקביות: SIGTERM → SIGKILL fallback (3s) → resolve בכל מקרה
   * אחרי 5s (לא נתקע לנצח גם אם ה-OS לא מדווח exit). משותף ל-close() *וגם*
   * ל-start() כשכישלון קורה אחרי spawn (ר' "סטיות מהתכנון" — process-leak
   * שנמצא ע"י calev phase-verification, לא רק risk תיאורטי).
   */
  private async _killProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const onExit = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      child.once("exit", onExit);
      child.once("close", onExit);

      child.kill(); // SIGTERM (Windows: TerminateProcess ישירות)

      const killTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 3000);

      const finalTimer = setTimeout(() => {
        clearTimeout(killTimer);
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 5000);

      child.once("exit", () => clearTimeout(finalTimer));
    });
  }

  on<EventName extends keyof ProtocolTransportEvents>(
    eventName: EventName,
    handler: ProtocolTransportEvents[EventName]
  ): () => void {
    const arr = this.handlers[eventName] as Array<ProtocolTransportEvents[EventName]>;
    arr.push(handler);
    return () => {
      const idx = arr.indexOf(handler);
      if (idx !== -1) arr.splice(idx, 1);
    };
  }

  private _emitFrame(update: RawStreamFrame["update"], raw: string): void {
    for (const h of this.handlers.frame) h(update, raw);
  }
  private _emitRaw(record: { direction: "inbound" | "outbound"; raw: string; timestamp: Date }): void {
    for (const h of this.handlers.raw) h(record);
  }
  private _emitError(err: Error): void {
    for (const h of this.handlers.error) h(err);
  }
  private _emitClose(code?: number): void {
    for (const h of this.handlers.close) h(code);
  }
}
