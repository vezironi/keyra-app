import { canonicalJson, type RecordKind } from "./records";

/** One side of a conflict: an envelope tombstone, or a live record with its canonical plain JSON. */
export type Side = { deleted: true } | { deleted: false; plain: string };

/** `changed` is true when `plain` differs from the winner side's original plain (the engine must push it). */
export type Resolution = { winner: "local" | "server"; plain?: string; changed: boolean };

const HISTORY_CAP = 10; // same cap the app applies in browser.ts

type Parsed = { ok: true; obj: Record<string, unknown>; at: number } | { ok: false; at: number };

function parse(plain: string): Parsed {
  try {
    const obj = JSON.parse(plain);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, at: 0 };
    const t = typeof obj.updatedAt === "string" ? Date.parse(obj.updatedAt) : NaN;
    return { ok: true, obj, at: Number.isNaN(t) ? 0 : t };
  } catch {
    return { ok: false, at: 0 };
  }
}

type History = { password: string; date: string };

/**
 * PROTOCOL.md "Conflict rule". Tombstone vs edit: the edit wins. Both tombstones: server.
 * Both edits: later `updatedAt` instant wins, ties go to the server; a missing/unparseable
 * `updatedAt` is the epoch. A side whose JSON cannot be parsed loses to a parseable side
 * (both broken: server). When both are logins with differing non-empty passwords, the
 * loser's password is appended to the winner's `passwordHistory` (capped to the newest 10,
 * no duplicate entry); the returned `plain` is then canonical JSON and `changed` is true,
 * even when the winner is the server.
 */
export function resolve(_kind: RecordKind, local: Side, server: Side): Resolution {
  if (local.deleted && server.deleted) return { winner: "server", changed: false };
  if (local.deleted) return { winner: "server", plain: (server as { plain: string }).plain, changed: false };
  if (server.deleted) return { winner: "local", plain: local.plain, changed: false };

  const l = parse(local.plain);
  const s = parse(server.plain);
  let winner: "local" | "server";
  if (l.ok !== s.ok) winner = l.ok ? "local" : "server";
  else winner = l.at > s.at ? "local" : "server";

  const win = winner === "local" ? local.plain : server.plain;
  if (!l.ok || !s.ok) return { winner, plain: win, changed: false };

  const [w, lo] = winner === "local" ? [l, s] : [s, l];
  const wp = w.obj.password;
  const lp = lo.obj.password;
  if (w.obj.type !== "login" || lo.obj.type !== "login" || typeof wp !== "string" || typeof lp !== "string" || !wp || !lp || wp === lp) {
    return { winner, plain: win, changed: false };
  }
  const date = typeof lo.obj.updatedAt === "string" ? lo.obj.updatedAt : new Date(0).toISOString();
  const prev = Array.isArray(w.obj.passwordHistory) ? (w.obj.passwordHistory as History[]) : [];
  if (prev.some((h) => h && h.password === lp && h.date === date)) return { winner, plain: win, changed: false };
  const next = canonicalJson({ ...w.obj, passwordHistory: [...prev, { password: lp, date }].slice(-HISTORY_CAP) });
  return { winner, plain: next, changed: next !== win };
}
