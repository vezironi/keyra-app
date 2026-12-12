import { describe, expect, it } from "vitest";
import { demoVault } from "../demo";
import { migrate } from "../defaults";
import type { VaultData } from "../types";
import { canonicalJson, join, normalizeIds, PREFS_ID, split, type PlainRecord } from "./records";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A demo vault with server-valid ids and folder timestamps filled in. */
const fresh = (): VaultData => migrate(normalizeIds(demoVault()));
const values = (m: Map<string, PlainRecord>) => [...m.values()];

describe("canonicalJson", () => {
  it("is independent of key order, drops undefined, keeps array order", () => {
    const a = { b: 1, a: { y: [3, 1, 2], x: undefined, z: "s" } };
    const b = { a: { z: "s", y: [3, 1, 2] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"y":[3,1,2],"z":"s"},"b":1}');
  });
});

describe("split / join", () => {
  it("round-trips a demo vault", () => {
    const v = fresh();
    const records = split(v);
    expect(join(values(records), v)).toEqual(v);
  });

  it("rebuilds from records only, taking device-local fields from local", () => {
    const v = fresh();
    const records = split(v);
    const local: VaultData = { ...fresh(), items: [], settings: { ...v.settings, theme: "dark", language: "en" }, lastAutoBackup: "x" };
    const out = join(values(records), local);
    expect(out.items).toEqual(v.items);
    expect(out.settings.theme).toBe("dark");
    expect(out.settings.language).toBe("en");
    expect(out.lastAutoBackup).toBe("x");
  });

  it("never puts device-local settings in a record", () => {
    const records = values(split(fresh()));
    const prefs = JSON.parse(records.find((r) => r.kind === "prefs")!.plain);
    expect(Object.keys(prefs.settings).sort()).toEqual(
      ["baseCurrency", "clipboardClearSeconds", "dateFormat", "notifications", "notifyCardExpiry", "notifyTrials", "rates"].sort(),
    );
    for (const k of ["theme", "font", "autoBackupDir", "browserIntegration", "closeToTray", "globalShortcut", "autoUpdate", "autoBackupDays", "autoBackupKeep", "sidebarCollapsed", "language", "showIcons", "autoLockMinutes", "autoRates"]) {
      expect(records.every((r) => !r.plain.includes(`"${k}"`))).toBe(true);
    }
  });

  it("round-trips a trashed item with deletedAt", () => {
    const v = fresh();
    const [first, ...rest] = v.items;
    const trashed = { ...first, deletedAt: "2026-01-02T03:04:05.000Z" };
    const v2: VaultData = { ...v, items: rest, trash: [trashed] };
    const records = split(v2);
    const rec = records.get(`item:${first.id}`)!;
    expect(rec.kind).toBe("item");
    expect(JSON.parse(rec.plain).deletedAt).toBe("2026-01-02T03:04:05.000Z");
    const out = join(values(records), v2);
    expect(out.trash).toEqual([trashed]);
    expect(out.items).toEqual(rest);
  });

  it("keeps attachment fileKey in the item record", () => {
    const v = fresh();
    const item = { ...v.items[0], attachments: [{ id: "a", name: "n", size: 1, addedAt: "t", fileKey: "KEY" }] };
    const v2 = { ...v, items: [item, ...v.items.slice(1)] };
    expect(split(v2).get(`item:${item.id}`)!.plain).toContain('"fileKey":"KEY"');
  });

  it("throws invalid_record_id for a non-UUID id", () => {
    expect(() => split(demoVault())).toThrow("invalid_record_id");
  });

  it("throws duplicate_record_id when an id is in both items and trash", () => {
    const v = fresh();
    expect(() => split({ ...v, trash: [{ ...v.items[0], deletedAt: "2026-01-01T00:00:00.000Z" }] })).toThrow("duplicate_record_id");
  });

  it("keys records as kind:id and uses the fixed prefs id", () => {
    const records = split(fresh());
    expect(records.has(`prefs:${PREFS_ID}`)).toBe(true);
    for (const [k, r] of records) expect(k).toBe(`${r.kind}:${r.id}`);
  });
});

describe("prefs updatedAt", () => {
  const key = `prefs:${PREFS_ID}`;
  it("is unchanged when content is unchanged and refreshed when a category is added", () => {
    const v = fresh();
    const first = split(v);
    const prev = new Map([[key, first.get(key)!.plain]]);
    const oldAt = JSON.parse(prev.get(key)!).updatedAt as string;
    const same = split(v, prev);
    expect(same.get(key)!.plain).toBe(prev.get(key));
    const changed = split({ ...v, categories: [...v.categories, "Extra"] }, new Map([[key, JSON.stringify({ ...JSON.parse(prev.get(key)!), updatedAt: "2000-01-01T00:00:00.000Z" })]]));
    const p = JSON.parse(changed.get(key)!.plain);
    expect(p.categories).toContain("Extra");
    expect(p.updatedAt).not.toBe("2000-01-01T00:00:00.000Z");
    expect(p.updatedAt >= oldAt).toBe(true);
  });
});

describe("normalizeIds", () => {
  const refs = (v: VaultData) => {
    const ids = new Set([...v.items, ...v.trash, ...v.folders, ...v.collections, ...v.subscriptions].map((x) => x.id));
    const out: string[] = [];
    for (const i of [...v.items, ...v.trash]) {
      if (i.folderId) out.push(i.folderId);
      out.push(...i.collectionIds);
    }
    for (const s of v.subscriptions) {
      if (s.cardId) out.push(s.cardId);
      if (s.loginId) out.push(s.loginId);
    }
    out.push(...Object.keys(v.breaches));
    return { ids, out };
  };

  it("turns demo ids into UUIDs and keeps every reference resolving", () => {
    const raw = demoVault();
    const before = refs(raw);
    expect(before.out.length).toBeGreaterThan(0);
    const v = normalizeIds(raw);
    const { ids, out } = refs(v);
    for (const id of ids) expect(id).toMatch(UUID);
    for (const r of out) expect(ids.has(r)).toBe(true);
    expect(out.length).toBe(before.out.length);
    expect(ids.size).toBe(before.ids.size);
  });

  it("lowercases uppercase UUIDs and rewrites references to them", () => {
    const v = fresh();
    const up = v.folders[0].id.toUpperCase();
    const v2: VaultData = { ...v, folders: [{ ...v.folders[0], id: up }, ...v.folders.slice(1)], items: v.items.map((i) => (i.folderId === v.folders[0].id ? { ...i, folderId: up } : i)) };
    const out = normalizeIds(v2);
    expect(out.folders[0].id).toBe(v.folders[0].id);
    expect(out.items).toEqual(v.items);
  });

  it("is idempotent", () => {
    const v = normalizeIds(demoVault());
    expect(normalizeIds(v)).toEqual(v);
  });

  it("round-trips split to join after normalizing", () => {
    const v = migrate(normalizeIds(demoVault()));
    expect(join(values(split(v)), v)).toEqual(v);
  });
});
