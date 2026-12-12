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

type Entry = { id?: unknown };

/**
 * D12: the loser's attachment entries the winner lacks (by id) are appended to the winner's,
 * in the loser's order, so a conflict never drops a file. Returns null when nothing is added,
 * or when either side's `attachments` is present but not an array (left as the winner has it).
 */
function attachmentUnion(w: Record<string, unknown>, lo: Record<string, unknown>): Entry[] | null {
  const wa = w.attachments === undefined ? [] : w.attachments;
  const la = lo.attachments;
  if (!Array.isArray(wa) || !Array.isArray(la)) return null;
  const ids = new Set((wa as Entry[]).map((a) => a?.id));
  const extra = (la as Entry[]).filter((a) => a && typeof a.id === "string" && !ids.has(a.id) && ids.add(a.id));
  return extra.length > 0 ? [...(wa as Entry[]), ...extra] : null;
}

/**
 * PROTOCOL.md "Conflict rule". Tombstone vs edit: the edit wins. Both tombstones: server.
 * Both edits: later `updatedAt` instant wins, ties go to the server; a missing/unparseable
 * `updatedAt` is the epoch. A side whose JSON cannot be parsed loses to a parseable side
 * (both broken: server). For items the winner keeps the union of both sides' attachments
 * (`attachmentUnion`). When both are logins with differing non-empty passwords, the
 * loser's password is appended to the winner's `passwordHistory` (capped to the newest 10,
 * no duplicate entry). When either adds something the returned `plain` is canonical JSON
 * and `changed` is true, even when the winner is the server.
 */
export function resolve(kind: RecordKind, local: Side, server: Side): Resolution {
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
  let obj = w.obj;
  let touched = false;
  if (kind === "item") {
    const union = attachmentUnion(w.obj, lo.obj);
    if (union) {
      obj = { ...obj, attachments: union };
      touched = true;
    }
  }
  const wp = obj.password;
  const lp = lo.obj.password;
  if (obj.type === "login" && lo.obj.type === "login" && typeof wp === "string" && typeof lp === "string" && wp && lp && wp !== lp) {
    const date = typeof lo.obj.updatedAt === "string" ? lo.obj.updatedAt : new Date(0).toISOString();
    const prev = Array.isArray(obj.passwordHistory) ? (obj.passwordHistory as History[]) : [];
    if (!prev.some((h) => h && h.password === lp && h.date === date)) {
      obj = { ...obj, passwordHistory: [...prev, { password: lp, date }].slice(-HISTORY_CAP) };
      touched = true;
    }
  }
  if (!touched) return { winner, plain: win, changed: false };
  const next = canonicalJson(obj);
  return { winner, plain: next, changed: next !== win };
}
