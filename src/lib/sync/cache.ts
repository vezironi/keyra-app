import { emptyVault, migrate } from "../defaults";
import type { VaultData } from "../types";
import type { CacheState } from "./engine";
import { normalizeIds } from "./records";

/**
 * The account cache JSON (`account_save` / `account_unlock`) is the engine's `CacheState`.
 * A device that just signed in has an empty cache (`""`): nothing pulled yet. Anything else
 * that is not a v1 cache throws `invalid_cache`; callers must not treat it as empty (that
 * would read as "the user deleted everything").
 */
export function parseCache(json: string): CacheState {
  if (json === "") return freshCache();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw "invalid_cache";
  }
  const c = raw as Partial<CacheState> | null;
  const strings = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === "string");
  const entries = (x: unknown) =>
    !!x &&
    typeof x === "object" &&
    !Array.isArray(x) &&
    Object.values(x).every((e) => !!e && typeof e === "object" && Number.isFinite(e.revision) && (e.plain === null || typeof e.plain === "string"));
  if (
    !c ||
    typeof c !== "object" ||
    c.v !== 1 ||
    !c.data ||
    typeof c.data !== "object" ||
    !Array.isArray(c.data.items) ||
    !Number.isFinite(c.cursor) ||
    !entries(c.synced) ||
    !strings(c.pendingUploads) ||
    (c.undecryptable !== undefined && !strings(c.undecryptable))
  )
    throw "invalid_cache";
  return { ...(c as CacheState), data: normalizeIds(migrate(c.data as VaultData)) };
}

/** The cache of a device that has pulled nothing yet. */
export function freshCache(data: VaultData = emptyVault()): CacheState {
  return { v: 1, data, cursor: 0, synced: {}, pendingUploads: [] };
}

/** The JSON `account_save` stores. */
export function serializeCache(state: CacheState, data: VaultData): string {
  return JSON.stringify({ ...state, data });
}
