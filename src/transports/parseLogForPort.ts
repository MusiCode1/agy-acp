// ─── agy --log-file parsing ─────────────────────────────────────────────────
// PURE. אותו regex בדיוק שה-extension.js הרשמי (Antigravity IDE) משתמש בו
// (ר' docs/research/provider-protocols/antigravity/notes.md, "--log-file").

const HTTPS_PORT_RE = /listening on random port at (\d+) for HTTPS/;

/** מחלץ את ה-HTTPS port מטקסט-לוג של agy. null אם לא נמצא. */
export function parseHttpsPortFromLog(logText: string): number | null {
  const match = HTTPS_PORT_RE.exec(logText);
  if (!match || !match[1]) return null;
  return Number(match[1]);
}
