import { describe, expect, it, vi } from "vitest";
import { migrate, newItem } from "../defaults";
import type { LegacyConversion, RecoveryKitResult } from "../api";
import type { Attachment, LoginItem, Subscription, TrashedItem, VaultData } from "../types";
import { join, normalizeIds, split } from "../sync/records";
import { sync as runEngine, type CacheState } from "../sync/engine";
import { freshCache, parseCache, serializeCache } from "../sync/cache";
import { FakeServer, fakeTransport, fromB64 } from "../sync/fakeServer";
import { classify, finishImportRetry, finishLink, finishMove, sameVault, withoutImport, importIntoAccount, joinLocalVault, type ImportMarker, legacyAttachmentIds, linkLocalVault, prepareLocalVault, pullAccount, rewriteAttachments, type MoveDeps, type MoveResult, type PreparedVault } from "./link";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEGACY_A = "0123456789abcdef0123456789abcdef";
const LEGACY_B = "fedcba9876543210fedcba9876543210";
const NEW_A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NEW_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const att = (id: string, name = "f.txt", fileKey?: string): Attachment => ({ id, name, size: 3, addedAt: "2026-01-01T00:00:00.000Z", ...(fileKey ? { fileKey } : {}) });

function sub(over: Partial<Subscription>): Subscription {
  return {
    id: crypto.randomUUID(),
    name: "Netflix",
    url: "",
    category: "Video",
    plan: "",
    price: 10,
    currency: "TRY",
    cycle: "monthly",
    cycleDays: 30,
    startDate: "2026-01-01",
    nextBillingDate: "2026-02-01",
    status: "active",
    trialEndsAt: "",
    cardId: null,
    loginId: null,
    reminderDays: 3,
    notes: "",
    usage: "",
    payments: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    cancelledAt: "",
    ...over,
  };
}

/** A local vault with folders, collections, a card and login referenced by a subscription, trash and legacy attachments. */
function localVault(): VaultData {
  const base = migrate({});
  const work = { id: crypto.randomUUID(), name: " Work ", updatedAt: "2026-01-01T00:00:00.000Z" };
  const home = { id: crypto.randomUUID(), name: "Home", updatedAt: "2026-01-01T00:00:00.000Z" };
  const fav = { id: crypto.randomUUID(), name: "Shared", updatedAt: "2026-01-01T00:00:00.000Z" };
  const card = { ...newItem("card", work.id), name: "Visa" };
  const login = { ...(newItem("login", home.id) as LoginItem), name: "Mail", collectionIds: [fav.id], attachments: [att(LEGACY_A, "a.pdf")] };
  const gone: TrashedItem = { ...newItem("note", work.id), name: "Old", attachments: [att(LEGACY_B, "b.png")], deletedAt: "2026-01-02T00:00:00.000Z" };
  const s = sub({ cardId: card.id, loginId: login.id });
  return {
    ...base,
    items: [card, login],
    trash: [gone],
    folders: [work, home],
    collections: [fav],
    subscriptions: [s],
    categories: ["Video", "Gaming"],
    breaches: { [login.id]: { at: "2026-01-01T00:00:00.000Z", count: 2 } },
    notified: [`${s.id}:2026-02-01`],
    settings: { ...base.settings, theme: "dark", baseCurrency: "TRY" },
  };
}

/** The account side: a folder named "work" (other case), a collection "shared", one item, its own prefs. */
function remoteVault(): VaultData {
  const base = migrate({});
  const work = { id: crypto.randomUUID(), name: "work", updatedAt: "2026-01-01T00:00:00.000Z" };
  const shared = { id: crypto.randomUUID(), name: "SHARED", updatedAt: "2026-01-01T00:00:00.000Z" };
  const item = { ...newItem("note", work.id), name: "Remote note", collectionIds: [shared.id] };
  return {
    ...base,
    items: [item],
    folders: [work],
    collections: [shared],
    categories: ["Music", "video"],
    settings: { ...base.settings, baseCurrency: "EUR", theme: "light" },
  };
}

const allIds = (d: VaultData) => [...d.items, ...d.trash, ...d.folders, ...d.collections, ...d.subscriptions].map((e) => e.id);

describe("importIntoAccount", () => {
  it("gives every local item, trash entry, subscription and collection a new uuid and drops nothing", () => {
    const local = localVault();
    const remote = remoteVault();
    const out = importIntoAccount(local, remote);
    const localIds = new Set(allIds(local));
    expect(out.items).toHaveLength(remote.items.length + local.items.length);
    expect(out.trash).toHaveLength(local.trash.length);
    expect(out.subscriptions).toHaveLength(local.subscriptions.length);
    for (const e of [...out.items, ...out.trash, ...out.subscriptions]) {
      expect(e.id).toMatch(UUID);
      expect(localIds.has(e.id)).toBe(false);
    }
    expect(out.items.map((i) => i.name).sort()).toEqual(["Mail", "Remote note", "Visa"]);
    expect(out.trash[0].name).toBe("Old");
  });

  it("creates no duplicate ids", () => {
    const out = importIntoAccount(localVault(), remoteVault());
    const ids = allIds(out);
    expect(new Set(ids).size).toBe(ids.length);
    // And the result splits into records (split refuses duplicate item ids).
    expect(() => split(out)).not.toThrow();
  });

  it("merges folders and collections by name (case-insensitive, trimmed), adds the rest", () => {
    const local = localVault();
    const remote = remoteVault();
    const out = importIntoAccount(local, remote);
    expect(out.folders.map((f) => f.name).sort()).toEqual(["Home", "work"]);
    expect(out.folders.find((f) => f.name === "work")!.id).toBe(remote.folders[0].id);
    expect(out.collections).toHaveLength(1);
    expect(out.collections[0].id).toBe(remote.collections[0].id);
  });

  it("remaps folderId, collectionIds, cardId and loginId", () => {
    const local = localVault();
    const remote = remoteVault();
    const out = importIntoAccount(local, remote);
    const visa = out.items.find((i) => i.name === "Visa")!;
    const mail = out.items.find((i) => i.name === "Mail")!;
    const home = out.folders.find((f) => f.name === "Home")!;
    expect(visa.folderId).toBe(remote.folders[0].id);
    expect(mail.folderId).toBe(home.id);
    expect(mail.collectionIds).toEqual([remote.collections[0].id]);
    expect(out.trash[0].folderId).toBe(remote.folders[0].id);
    const s = out.subscriptions[0];
    expect(s.cardId).toBe(visa.id);
    expect(s.loginId).toBe(mail.id);
    // Breach results and reminder keys follow the new ids.
    expect(out.breaches[mail.id]).toEqual({ at: "2026-01-01T00:00:00.000Z", count: 2 });
    expect(out.notified).toEqual([`${s.id}:2026-02-01`]);
  });

  it("keeps the account prefs, unions the categories, keeps this device's local settings", () => {
    const out = importIntoAccount(localVault(), remoteVault());
    expect(out.settings.baseCurrency).toBe("EUR");
    expect(out.settings.theme).toBe("dark");
    expect(out.categories).toEqual(["Music", "video", "Gaming"]);
  });

  it("does not carry device-local top-level flags such as `test` into the account", () => {
    const out = importIntoAccount({ ...localVault(), test: true }, remoteVault());
    expect(out.test).toBeUndefined();
    expect("test" in out).toBe(false);
  });

  it("leaves the remote records untouched", () => {
    const remote = remoteVault();
    const out = importIntoAccount(localVault(), remote);
    expect(out.items).toContainEqual(remote.items[0]);
    expect(out.collections).toEqual(remote.collections);
  });
});

describe("rewriteAttachments", () => {
  const conv: LegacyConversion = { converted: [{ legacyId: LEGACY_A, id: NEW_A, fileKey: "KEY-A" }], skipped: [{ legacyId: LEGACY_B, reason: "attachment_missing" }] };

  it("lists the legacy attachment ids of items and trash", () => {
    expect(legacyAttachmentIds(localVault()).sort()).toEqual([LEGACY_A, LEGACY_B]);
  });

  it("maps legacy ids to the new ids and fileKeys", () => {
    const { data } = rewriteAttachments(localVault(), conv);
    const mail = data.items.find((i) => i.name === "Mail")!;
    expect(mail.attachments).toEqual([{ ...att(NEW_A, "a.pdf"), fileKey: "KEY-A" }]);
  });

  it("drops skipped entries from the account copy and reports them with their names", () => {
    const { data, dropped } = rewriteAttachments(localVault(), conv);
    expect(data.trash[0].attachments).toEqual([]);
    expect(dropped).toEqual([{ legacyId: LEGACY_B, reason: "attachment_missing", name: "b.png" }]);
  });

  it("leaves account-format attachments alone", () => {
    const v = localVault();
    v.items[0] = { ...v.items[0], attachments: [att(NEW_B, "x", "K")] };
    const { data } = rewriteAttachments(v, conv);
    expect(data.items[0].attachments).toEqual([att(NEW_B, "x", "K")]);
  });
});

describe("prepareLocalVault", () => {
  it("normalizes ids, converts legacy attachments and lists what to retire", async () => {
    const v = localVault();
    v.items[0] = { ...v.items[0], id: "demo-1" };
    v.subscriptions[0] = { ...v.subscriptions[0], cardId: "demo-1" };
    const convert = vi.fn(async (ids: string[]): Promise<LegacyConversion> => ({
      converted: ids.map((legacyId, i) => ({ legacyId, id: [NEW_A, NEW_B][i], fileKey: `K${i}` })),
      skipped: [],
    }));
    const p = await prepareLocalVault(v, convert);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(p.data.items[0].id).toMatch(UUID);
    expect(p.data.subscriptions[0].cardId).toBe(p.data.items[0].id);
    expect(p.retireIds.sort()).toEqual([LEGACY_A, LEGACY_B].sort());
    expect(p.uploadIds.sort()).toEqual([NEW_A, NEW_B].sort());
    expect(p.skipped).toEqual([]);
  });

  it("does not call convert without legacy attachments", async () => {
    const v = { ...localVault(), trash: [] };
    v.items = v.items.map((i) => ({ ...i, attachments: [] }));
    const convert = vi.fn();
    const p = await prepareLocalVault(v, convert);
    expect(convert).not.toHaveBeenCalled();
    expect(p.retireIds).toEqual([]);
  });
});

describe("classify", () => {
  const state = freshCache();
  const report = { pulled: 0, pushed: 3, conflicts: 0, skipped: [] as string[], incomplete: false };
  it("is done only for a clean run with nothing pending", () => {
    expect(classify(report, state, false)).toBe("done");
    expect(classify(report, { ...state, pendingUploads: ["x"] }, false)).toBe("partial");
    expect(classify({ ...report, skipped: ["too_large:x"] }, state, false)).toBe("partial");
    expect(classify({ ...report, incomplete: true, error: "offline" }, state, false)).toBe("partial");
  });
  it("is failed when nothing reached the server", () => {
    expect(classify({ ...report, pushed: 0, incomplete: true, error: "offline" }, state, false)).toBe("failed");
    // Once an earlier run pushed something, the account holds data: never failed again.
    expect(classify({ ...report, pushed: 0, incomplete: true, error: "offline" }, state, true)).toBe("partial");
  });
});

/** Deps over a fake server; `saved` is the last persisted cache JSON. */
function fakeDeps(server: FakeServer, opts: { failUpload?: Set<string> } = {}) {
  const t = fakeTransport(server, opts);
  const out = {
    saved: "",
    retired: null as string[] | null,
    forgotten: false,
    deps: {
      sync: (s: CacheState, d: VaultData) => runEngine(s, d, t),
      save: async (json: string) => void (out.saved = json),
      removeLocal: async () => {},
      retire: async (ids: string[]) => void (out.retired = ids),
      forget: async () => void (out.forgotten = true),
    } satisfies MoveDeps,
  };
  return out;
}

const kit: RecoveryKitResult = { recoveryCode: "AAAA-BBBB", localSaved: true };

/** Sign-up, then (after the kit was shown) the move. */
async function linkAndFinish(p: PreparedVault, signup: (cache: string) => Promise<RecoveryKitResult>, deps: MoveDeps): Promise<MoveResult & { kit: RecoveryKitResult }> {
  const started = await linkLocalVault(p, signup);
  return { ...(await finishLink(p, started.state, deps)), kit: started.kit };
}

describe("linkLocalVault", () => {
  const prepared = async (v = localVault()) =>
    prepareLocalVault(v, async (ids) => ({ converted: ids.map((legacyId, i) => ({ legacyId, id: [NEW_A, NEW_B][i], fileKey: `K${i}` })), skipped: [] }));

  it("returns the kit right after sign-up, before any sync or upload", async () => {
    const server = new FakeServer();
    const p = await prepared();
    let cache = "";
    const started = await linkLocalVault(p, async (c) => ((cache = c), kit));
    expect(started.kit).toBe(kit);
    expect(server.pushLog).toHaveLength(0);
    expect(server.attachments.size).toBe(0);
    // The state the move continues from is the cache sign-up wrote.
    expect(started.state.data).toEqual(p.data);
    expect(parseCache(cache).data).toEqual(p.data);
    expect(parseCache(cache).pendingUploads.sort()).toEqual([NEW_A, NEW_B].sort());
    expect(started.state.pendingUploads.sort()).toEqual([NEW_A, NEW_B].sort());
  });

  it("then syncs everything and retires the local vault", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const p = await prepared();
    const res = await linkAndFinish(p, async () => kit, f.deps);
    expect(res.outcome).toBe("done");
    expect(res.kit).toBe(kit);
    expect(f.retired!.sort()).toEqual([LEGACY_A, LEGACY_B].sort());
    expect(server.attachments.size).toBe(2);
    // Every local record is on the server.
    const serverData = join(
      [...server.records.values()].map((r) => ({ kind: r.type, id: r.id, plain: fromB64(r.ciphertext).slice(`${r.type}|${r.id}|`.length) })),
      p.data,
    );
    expect(serverData.items.map((i) => i.id).sort()).toEqual(p.data.items.map((i) => i.id).sort());
    expect(parseCache(f.saved).pendingUploads).toEqual([]);
  });

  it("keeps the local vault when attachments were skipped", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const p = await prepareLocalVault(localVault(), async () => ({ converted: [{ legacyId: LEGACY_A, id: NEW_A, fileKey: "K" }], skipped: [{ legacyId: LEGACY_B, reason: "attachment_corrupt" }] }));
    const res = await linkAndFinish(p, async () => kit, f.deps);
    expect(res.outcome).toBe("done");
    expect(res.keptLocal).toBe(true);
    expect(f.retired).toBeNull();
  });

  it("rolls back to the local vault when nothing reached the server", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), push: async () => Promise.reject("offline") });
    const res = await linkAndFinish(await prepared(), async () => kit, f.deps);
    expect(res.outcome).toBe("failed");
    expect(res.error).toBe("offline");
    expect(f.forgotten).toBe(true);
    expect(f.retired).toBeNull();
  });

  it("keeps both when the sync only partly succeeded", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server, { failUpload: new Set([NEW_A]) });
    const res = await linkAndFinish(await prepared(), async () => kit, f.deps);
    expect(res.outcome).toBe("partial");
    expect(f.forgotten).toBe(false);
    expect(f.retired).toBeNull();
    expect(res.state.pendingUploads).toContain(NEW_A);
  });

  it("returns the kit untouched when the account file could not be written", async () => {
    const res = await linkLocalVault(await prepared(), async () => ({ ...kit, localSaved: false }));
    expect(res.kit.localSaved).toBe(false);
  });

  it("a move that throws is partial with pushed set, so no retry can forget the account", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const p = await prepared();
    const started = await linkLocalVault(p, async () => kit);
    const save = f.deps.save;
    f.deps.save = async () => Promise.reject("write_failed:disk full");
    const res = await finishLink(p, started.state, f.deps);
    expect(res.outcome).toBe("partial");
    expect(res.error).toBe("write_failed:disk full");
    expect(res.pushed).toBe(true);
    expect(f.retired).toBeNull();
    expect(f.forgotten).toBe(false);
    // A retry that reaches nothing stays partial: the account may hold data.
    f.deps.save = save;
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), pull: async () => Promise.reject("offline") });
    const again = await finishLink(p, res.state, f.deps, res.pushed);
    expect(again.outcome).toBe("partial");
    expect(f.forgotten).toBe(false);
  });

  it("leaves everything as it was when sign-up fails", async () => {
    await expect(linkLocalVault(await prepared(), async () => Promise.reject("api:invalid_code"))).rejects.toBe("api:invalid_code");
  });
});

describe("joinLocalVault", () => {
  it("merges the local vault into the pulled account and pushes it, then retires", async () => {
    const server = new FakeServer();
    // The account already holds a vault from another device.
    const other = normalizeIds(remoteVault());
    await runEngine(freshCache(other), other, fakeTransport(server));
    const f = fakeDeps(server);
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    expect(pulled.data.items).toHaveLength(1);

    const p = await prepareLocalVault(localVault(), async (ids) => ({ converted: ids.map((legacyId, i) => ({ legacyId, id: [NEW_A, NEW_B][i], fileKey: `K${i}` })), skipped: [] }));
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps);
    expect(res.outcome).toBe("done");
    expect(res.data.items).toHaveLength(3);
    expect(res.data.folders.map((x) => x.name).sort()).toEqual(["Home", "work"]);
    expect(f.retired!.sort()).toEqual([LEGACY_A, LEGACY_B].sort());
    expect([...server.records.values()].filter((r) => r.type === "item" && !r.deleted)).toHaveLength(4);
  });

  it("reports a failure after the merge as partial with the merged state, so a retry pushes the same ids", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    const p = await prepareLocalVault({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })) }, async () => ({ converted: [], skipped: [] }));
    let fail = true;
    const save = f.deps.save;
    f.deps.save = async (json) => (fail ? Promise.reject("write_failed:x") : save(json));
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps);
    expect(res.outcome).toBe("partial");
    // Nothing lost or retired; the retry is finishMove on the returned state.
    expect(f.retired).toBeNull();
    expect(f.forgotten).toBe(false);
    fail = false;
    const { finishMove } = await import("./link");
    const again = await finishMove(p, res.state, res.data, f.deps, res.pushed);
    expect(again.outcome).toBe("done");
    expect(again.data.items.map((i) => i.id).sort()).toEqual(res.data.items.map((i) => i.id).sort());
    expect([...server.records.values()].filter((r) => r.type === "item")).toHaveLength(res.data.items.length);
  });
});

describe("importing a leftover vault into an account in use (keepAccount)", () => {
  const marker: ImportMarker = { vaultModifiedMs: 1765500000000, vaultSize: 1234, at: "2026-12-12T00:00:00.000Z", retireIds: [LEGACY_A], skipped: 0 };
  const plain = () => ({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })) });

  it("restores the pre-import cache when nothing reached the server, and never forgets the account", async () => {
    const server = new FakeServer();
    const other = normalizeIds(remoteVault());
    await runEngine(freshCache(other), other, fakeTransport(server));
    const f = fakeDeps(server);
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), push: async () => Promise.reject("offline") });
    const p = await prepareLocalVault(plain(), async () => ({ converted: [], skipped: [] }));
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps, { keepAccount: true, marker });
    expect(res.outcome).toBe("failed");
    expect(res.restored).toBe(true);
    expect(f.forgotten).toBe(false);
    // The cache on disk is the pulled account again: no imported item is left to push.
    expect(f.saved).toBe(serializeCache(pulled.state, pulled.data));
    expect(res.data.items.map((i) => i.id)).toEqual(pulled.data.items.map((i) => i.id));
    expect(parseCache(f.saved).importedFrom).toBeUndefined();
  });

  it("records the import in the cache on a partial result, and the engine keeps that marker", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    let fail = true;
    const save = f.deps.save;
    f.deps.save = async (json) => (fail ? Promise.reject("write_failed:x") : save(json));
    const p = await prepareLocalVault(plain(), async () => ({ converted: [], skipped: [] }));
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps, { keepAccount: true, marker });
    expect(res.outcome).toBe("partial");
    expect(res.state.importedFrom).toEqual(marker);
    // "Later": the store syncs this state; the marker survives the run (no fresh re-import offered).
    fail = false;
    const r = await runEngine(res.state, res.data, fakeTransport(server));
    expect(r.state.importedFrom).toEqual(marker);
    expect(parseCache(serializeCache(r.state, r.data)).importedFrom).toEqual(marker);
  });
});

describe("finishImportRetry", () => {
  const marker: ImportMarker = { vaultModifiedMs: 1, vaultSize: 1, at: "2026-12-12T00:00:00.000Z", retireIds: [LEGACY_A, LEGACY_B], skipped: 0 };

  it("stays partial while the merged records are not all on the server", async () => {
    const retire = vi.fn(async () => {});
    expect(await finishImportRetry(marker, { sync: async () => ({ clean: false }), stillSame: async () => true, retire })).toBe("partial");
    expect(retire).not.toHaveBeenCalled();
  });

  it("retires exactly the converted legacy files once everything synced", async () => {
    const retire = vi.fn(async (_ids: string[]) => {});
    expect(await finishImportRetry(marker, { sync: async () => ({ clean: true }), stillSame: async () => true, retire })).toBe("done");
    expect(retire).toHaveBeenCalledWith([LEGACY_A, LEGACY_B]);
  });

  it("keeps the local vault when attachments were left out", async () => {
    const retire = vi.fn(async () => {});
    expect(await finishImportRetry({ ...marker, skipped: 2 }, { sync: async () => ({ clean: true }), stillSame: async () => true, retire })).toBe("keptLocal");
    expect(retire).not.toHaveBeenCalled();
  });
});

describe("strict vault identity for the import retry", () => {
  const marker: ImportMarker = { vaultModifiedMs: 1765500000000, vaultSize: 1234, at: "2026-12-12T00:00:00.000Z", retireIds: [LEGACY_A], skipped: 0 };

  it("is the same vault only when size and time are both known and equal", () => {
    expect(sameVault(marker, { exists: true, size: 1234, modifiedMs: 1765500000000 })).toBe(true);
    expect(sameVault(marker, { exists: true, size: 1234, modifiedMs: 1765500000001 })).toBe(false);
    expect(sameVault(marker, { exists: true, size: 1235, modifiedMs: 1765500000000 })).toBe(false);
    // Unknown on either side is never "the same": a normal import is offered, never a retire.
    expect(sameVault(marker, { exists: true, size: 1234, modifiedMs: null })).toBe(false);
    expect(sameVault(marker, { exists: true, size: 1234 })).toBe(false);
    expect(sameVault({ ...marker, vaultModifiedMs: null }, { exists: true, size: 1234, modifiedMs: 1765500000000 })).toBe(false);
    expect(sameVault(marker, { exists: false, size: 1234, modifiedMs: 1765500000000 })).toBe(false);
    expect(sameVault(undefined, { exists: true, size: 1234, modifiedMs: 1765500000000 })).toBe(false);
  });

  it("re-checks the file right before retiring and never retires a different one", async () => {
    const retire = vi.fn(async () => {});
    const order: string[] = [];
    const res = await finishImportRetry(marker, {
      sync: async () => (order.push("sync"), { clean: true }),
      stillSame: async () => (order.push("check"), false),
      retire,
    });
    expect(res).toBe("changed");
    expect(order).toEqual(["sync", "check"]);
    expect(retire).not.toHaveBeenCalled();
  });

  it("clears the marker on a successful retire (finishMove) and with withoutImport", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const p = await prepareLocalVault({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })) }, async () => ({ converted: [], skipped: [] }));
    const st: CacheState = { ...freshCache(p.data), importedFrom: marker };
    const res = await finishMove(p, st, p.data, f.deps);
    expect(res.outcome).toBe("done");
    expect(f.retired).toEqual([]);
    expect(res.state.importedFrom).toBeUndefined();
    expect(withoutImport(st).importedFrom).toBeUndefined();
    expect(withoutImport(st).cursor).toBe(st.cursor);
  });

  it("a restore that fails is reported as such, not as a push, and keeps the marker", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), push: async () => Promise.reject("offline") });
    let saves = 0;
    f.deps.save = async () => {
      // The merged save works; writing the pre-import cache back does not.
      if (++saves > 1) throw "write_failed:disk full";
    };
    const p = await prepareLocalVault({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })) }, async () => ({ converted: [], skipped: [] }));
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps, { keepAccount: true, marker });
    expect(res.outcome).toBe("partial");
    expect(res.pushed).toBe(false);
    expect(res.restoreFailed).toBe(true);
    expect(res.error).toBe("write_failed:disk full");
    expect(res.state.importedFrom).toEqual(marker);
    expect(f.forgotten).toBe(false);
  });
});

describe("pullAccount: the first pull keeps an existing account cache", () => {
  /** A device that synced the account, then edited offline (unsynced), with device-local settings. */
  async function existing(server: FakeServer) {
    const base = normalizeIds(remoteVault());
    const first = await runEngine(freshCache(base), base, fakeTransport(server));
    const x = first.data.items[0];
    const data: VaultData = {
      ...first.data,
      items: [{ ...x, name: "edited offline", updatedAt: "2026-12-01T00:00:00.000Z" }],
      settings: { ...first.data.settings, autoLockMinutes: 42, theme: "dark" },
      lastAutoBackup: "2026-12-01T00:00:00.000Z",
    };
    const state: CacheState = { ...first.state, data };
    return { json: serializeCache(state, data), state, data, id: x.id };
  }

  it("runs the engine on the existing cache: unsynced edits and device-local settings survive", async () => {
    const server = new FakeServer();
    const ex = await existing(server);
    const f = fakeDeps(server);
    const res = await pullAccount({ ...f.deps, load: async () => ex.json });
    expect(res.error).toBeUndefined();
    const saved = parseCache(f.saved);
    expect(saved.data.items.find((i) => i.id === ex.id)?.name).toBe("edited offline");
    expect(saved.data.settings.autoLockMinutes).toBe(42);
    expect(saved.data.settings.theme).toBe("dark");
    expect(saved.data.lastAutoBackup).toBe("2026-12-01T00:00:00.000Z");
    // The edit went to the server too.
    expect(server.plain(ex.id)).toContain("edited offline");
    expect(res.original.data.items[0].name).toBe("edited offline");
  });

  it("starts from a fresh cache when there is none yet", async () => {
    const server = new FakeServer();
    const other = normalizeIds(remoteVault());
    await runEngine(freshCache(other), other, fakeTransport(server));
    const f = fakeDeps(server);
    const res = await pullAccount({ ...f.deps, load: async () => "" });
    expect(res.data.items).toHaveLength(1);
    expect(parseCache(f.saved).data.items).toHaveLength(1);
  });

  it("writes nothing when the pull fails", async () => {
    const server = new FakeServer();
    const ex = await existing(server);
    const f = fakeDeps(server);
    let saves = 0;
    const removed: string[][] = [];
    const res = await pullAccount({
      ...f.deps,
      sync: (s, d) => runEngine(s, d, { ...fakeTransport(server), pull: async () => Promise.reject("offline") }),
      save: async () => void saves++,
      removeLocal: async (ids) => void removed.push(ids),
      load: async () => ex.json,
    });
    expect(res.error).toBe("offline");
    expect(saves).toBe(0);
    expect(removed).toEqual([]);
    // Continuing offline uses the existing cache, never an empty one.
    expect(res.state.data.items[0].name).toBe("edited offline");
  });

  it("never treats an unreadable cache as empty", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    let saves = 0;
    await expect(pullAccount({ ...f.deps, save: async () => void saves++, load: async () => "{not json" })).rejects.toBe("invalid_cache");
    expect(saves).toBe(0);
  });

  it("a failed keepAccount import restores the original cache (pre-pull), with its device-local settings", async () => {
    const server = new FakeServer();
    const ex = await existing(server);
    const f = fakeDeps(server);
    const pulled = await pullAccount({ ...f.deps, load: async () => ex.json });
    const marker: ImportMarker = { vaultModifiedMs: 1, vaultSize: 1, at: "2026-12-12T00:00:00.000Z", retireIds: [], skipped: 0 };
    const p = await prepareLocalVault({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })) }, async () => ({ converted: [], skipped: [] }));
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), push: async () => Promise.reject("offline") });
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps, { keepAccount: true, marker, original: pulled.original });
    expect(res.outcome).toBe("failed");
    expect(res.restored).toBe(true);
    expect(f.saved).toBe(serializeCache(pulled.original, pulled.original.data));
    expect(res.state).toEqual(pulled.original);
  });

  it("a keepAccount import keeps the account's device-local settings, not the leftover vault's", async () => {
    const server = new FakeServer();
    const ex = await existing(server);
    const f = fakeDeps(server);
    const pulled = await pullAccount({ ...f.deps, load: async () => ex.json });
    const p = await prepareLocalVault({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })), settings: { ...localVault().settings, autoLockMinutes: 1, theme: "light" } }, async () => ({ converted: [], skipped: [] }));
    const marker: ImportMarker = { vaultModifiedMs: 1, vaultSize: 1, at: "2026-12-12T00:00:00.000Z", retireIds: [], skipped: 0 };
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps, { keepAccount: true, marker, original: pulled.original });
    expect(res.outcome).toBe("done");
    expect(res.data.settings.autoLockMinutes).toBe(42);
    expect(res.data.settings.theme).toBe("dark");
    expect(res.data.lastAutoBackup).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("import marker on every move (stranded vault.keyra is never a fresh import)", () => {
  const marker: ImportMarker = { vaultModifiedMs: 1765500000000, vaultSize: 1234, at: "2026-12-12T00:00:00.000Z", retireIds: [LEGACY_A], skipped: 0 };
  const plainPrepared = () => prepareLocalVault({ ...localVault(), trash: [], items: localVault().items.map((i) => ({ ...i, attachments: [] })) }, async () => ({ converted: [], skipped: [] }));

  it("linkLocalVault writes the marker into the sign-up cache", async () => {
    let cache = "";
    const started = await linkLocalVault(await plainPrepared(), async (c) => ((cache = c), kit), marker);
    expect(parseCache(cache).importedFrom).toEqual(marker);
    expect(started.state.importedFrom).toEqual(marker);
  });

  it("a partial link keeps the marker so Settings offers completing it", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const p = await plainPrepared();
    const started = await linkLocalVault(p, async () => kit, marker);
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), pull: async () => Promise.reject("offline") });
    const res = await finishLink(p, started.state, f.deps, true);
    expect(res.outcome).toBe("partial");
    expect(parseCache(f.saved).importedFrom).toEqual(marker);
  });

  it("joinLocalVault (onboarding, no keepAccount) records the marker before the first save of merged data", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server);
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    const saves: string[] = [];
    f.deps.save = async (json) => void saves.push(json);
    f.deps.sync = (s, d) => runEngine(s, d, { ...fakeTransport(server), push: async () => Promise.reject("offline") });
    const p = await plainPrepared();
    await joinLocalVault(p, pulled.state, pulled.data, f.deps, { marker });
    expect(saves.length).toBeGreaterThan(0);
    expect(parseCache(saves[0]).importedFrom).toEqual(marker);
  });

  it("joinLocalVault keeps the marker on a partial result", async () => {
    const server = new FakeServer();
    const f = fakeDeps(server, { failUpload: new Set([NEW_A]) });
    const pulled = await runEngine(freshCache(), migrate({}), fakeTransport(server));
    const p = await prepareLocalVault(localVault(), async (ids) => ({ converted: ids.map((legacyId, i) => ({ legacyId, id: [NEW_A, NEW_B][i], fileKey: `K${i}` })), skipped: [] }));
    const res = await joinLocalVault(p, pulled.state, pulled.data, f.deps, { marker });
    expect(res.outcome).toBe("partial");
    expect(res.state.importedFrom).toEqual(marker);
    expect(parseCache(f.saved).importedFrom).toEqual(marker);
  });
});
