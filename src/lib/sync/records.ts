import { migrate } from "../defaults";
import { nowIso, uid } from "../format";
import type { BreachResult, Collection, Folder, Settings, Subscription, TrashedItem, VaultData, VaultItem } from "../types";

export type RecordKind = "item" | "folder" | "collection" | "subscription" | "prefs";

/** Fixed id of the single `prefs` record (PROTOCOL.md). */
export const PREFS_ID = "00000000-0000-4000-8000-000000000000";

/** A record before encryption: `plain` is canonical JSON. */
export type PlainRecord = { kind: RecordKind; id: string; plain: string };

/**
 * Settings that sync (PROTOCOL.md). Everything else is device-local, decided explicitly:
 * `language` and `showIcons` are per-device UI preferences; `autoLockMinutes` is a
 * per-device security policy; `autoRates` is a per-device network behaviour (the fetched
 * `rates` themselves do sync). `notified`, `lastAutoBackup` and `ratesUpdatedAt` are
 * device-local too.
 */
export const SYNCED_SETTINGS = [
  "baseCurrency",
  "rates",
  "dateFormat",
  "notifications",
  "notifyTrials",
  "notifyCardExpiry",
  "clipboardClearSeconds",
] as const satisfies readonly (keyof Settings)[];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Canonical JSON: keys sorted recursively, no whitespace, arrays keep order, `undefined` dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

function pick<T extends object, K extends keyof T>(o: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = o[k];
  return out;
}

function checkId(id: string): string {
  if (!UUID_RE.test(id)) throw new Error("invalid_record_id");
  return id;
}

/**
 * Splits the vault into sync records keyed `kind:id`. Trash entries become `item` records
 * (they keep `deletedAt`). `prev` holds the last synced canonical plaintext by key; the
 * prefs `updatedAt` is only refreshed when the prefs content (without `updatedAt`) differs
 * from it. With no previous prefs there is nothing to compare, so it is stamped now.
 */
export function split(data: VaultData, prev: Map<string, string> = new Map()): Map<string, PlainRecord> {
  const out = new Map<string, PlainRecord>();
  const put = (kind: RecordKind, id: string, value: unknown) => {
    checkId(id);
    if (kind === "item" && out.has(`item:${id}`)) throw new Error("duplicate_record_id");
    out.set(`${kind}:${id}`, { kind, id, plain: canonicalJson(value) });
  };
  for (const i of data.items) put("item", i.id, i);
  for (const i of data.trash) put("item", i.id, i);
  for (const f of data.folders) put("folder", f.id, f);
  for (const c of data.collections) put("collection", c.id, c);
  for (const s of data.subscriptions) put("subscription", s.id, s);

  const content = { categories: data.categories, breaches: data.breaches, settings: pick(data.settings, SYNCED_SETTINGS) };
  let updatedAt = nowIso();
  const before = prev.get(`prefs:${PREFS_ID}`);
  if (before) {
    try {
      const { updatedAt: oldAt, ...rest } = JSON.parse(before) as { updatedAt?: string };
      if (typeof oldAt === "string" && canonicalJson(rest) === canonicalJson(content)) updatedAt = oldAt;
    } catch {
      /* unreadable previous prefs: treat as changed */
    }
  }
  put("prefs", PREFS_ID, { ...content, updatedAt });
  return out;
}

/**
 * Rebuilds the vault from records. Records are the truth for synced content: an item,
 * folder, ... that exists locally but has no record is NOT kept. Device-local fields
 * (non-synced settings, notified, lastAutoBackup, ratesUpdatedAt, test) come from `local`.
 * If there is no prefs record, local categories/breaches/synced settings are kept.
 */
export function join(records: Iterable<PlainRecord>, local: VaultData): VaultData {
  const items: VaultItem[] = [];
  const trash: TrashedItem[] = [];
  const folders: Folder[] = [];
  const collections: Collection[] = [];
  const subscriptions: Subscription[] = [];
  let prefs: { categories?: string[]; breaches?: Record<string, BreachResult>; settings?: Partial<Settings> } | null = null;
  for (const r of records) {
    const v = JSON.parse(r.plain);
    switch (r.kind) {
      case "item":
        if (typeof v.deletedAt === "string") trash.push(v as TrashedItem);
        else items.push(v as VaultItem);
        break;
      case "folder":
        folders.push(v);
        break;
      case "collection":
        collections.push(v);
        break;
      case "subscription":
        subscriptions.push(v);
        break;
      case "prefs":
        prefs = v;
        break;
    }
  }
  return migrate({
    ...local,
    items,
    trash,
    folders,
    collections,
    subscriptions,
    categories: prefs?.categories ?? local.categories,
    breaches: prefs?.breaches ?? local.breaches,
    settings: { ...local.settings, ...(prefs?.settings ? pick(prefs.settings as Settings, SYNCED_SETTINGS.filter((k) => k in prefs!.settings!)) : {}) },
  });
}

/**
 * Gives every entity an id the server accepts (lowercase hyphenated UUID): uppercase UUIDs
 * are lowercased, anything else (e.g. the demo's `demo-N`) gets a fresh UUID, and every
 * reference is rewritten: item folderId/collectionIds, subscription cardId/loginId, breach
 * keys (login ids) and the `${subscriptionId}:${date}` reminder keys. Idempotent.
 */
export function normalizeIds(data: VaultData): VaultData {
  const map = new Map<string, string>();
  const entities = [...data.items, ...data.trash, ...data.folders, ...data.collections, ...data.subscriptions];
  for (const e of entities) {
    if (map.has(e.id)) continue;
    map.set(e.id, UUID_RE.test(e.id) ? e.id : UUID_RE.test(e.id.toLowerCase()) ? e.id.toLowerCase() : uid());
  }
  const re = (id: string) => map.get(id) ?? id;
  const reOpt = (id: string | null) => (id === null ? null : re(id));
  const item = <T extends VaultItem>(i: T): T => ({ ...i, id: re(i.id), folderId: reOpt(i.folderId), collectionIds: i.collectionIds.map(re) });
  return {
    ...data,
    items: data.items.map(item),
    trash: data.trash.map(item),
    folders: data.folders.map((f) => ({ ...f, id: re(f.id) })),
    collections: data.collections.map((c) => ({ ...c, id: re(c.id) })),
    subscriptions: data.subscriptions.map((s) => ({ ...s, id: re(s.id), cardId: reOpt(s.cardId), loginId: reOpt(s.loginId) })),
    breaches: Object.fromEntries(Object.entries(data.breaches).map(([k, v]) => [re(k), v])),
    notified: data.notified.map((n) => {
      const at = n.indexOf(":");
      return at < 0 ? n : `${re(n.slice(0, at))}${n.slice(at)}`;
    }),
  };
}
