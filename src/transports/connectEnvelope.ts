// ─── Connect-RPC envelope framing (streaming) ──────────────────────────────
// PURE. היגיון זהה ל-research-assets/antigravity/agy-http-e2e-test.mjs
// (encodeEnvelope / streamPost frame-parsing loop) — הועתק, לא הומצא-מחדש.
// פורמט: 1 byte flag (תמיד 0 ב-agy) + 4 byte BE length + JSON payload (utf8).

/** מקודד payload ל-Connect-RPC envelope בודד (flag=0). */
export function encodeConnectEnvelope(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(5);
  header.writeUInt8(0, 0);
  header.writeUInt32BE(json.length, 1);
  return Buffer.concat([header, json]);
}

export interface DecodeResult {
  frames: Buffer[];
  remainder: Buffer;
}

/**
 * חותך frames שלמים (5+len bytes) מתוך buf, ומחזיר את מה שנשאר (remainder)
 * לצירוף ל-chunk הבא — streaming-safe (לא מניח שה-buffer מכיל frame שלם).
 */
export function decodeConnectEnvelopeChunks(buf: Buffer): DecodeResult {
  const frames: Buffer[] = [];
  let offset = 0;

  while (buf.length - offset >= 5) {
    const len = buf.readUInt32BE(offset + 1);
    if (buf.length - offset < 5 + len) break; // גוף חלקי — עוצרים, לא חותכים
    const frame = buf.subarray(offset + 5, offset + 5 + len);
    frames.push(frame);
    offset += 5 + len;
  }

  return { frames, remainder: buf.subarray(offset) };
}
