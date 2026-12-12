import { describe, expect, it } from "vitest";
import { demoVault } from "../demo";
import { emptyVault, migrate, newItem } from "../defaults";
import type { Attachment, LoginItem, NoteItem, VaultData, VaultItem } from "../types";
import { applyRemovals, hasUnsynced, rebase, sync, type CacheState, type Transport } from "./engine";
import { FakeServer, fakeTransport, type FakeTransportOptions } from "./fakeServer";
import { normalizeIds, PREFS_ID, split } from "./records";

const DAY = 86_400_000;
const at = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();

const initial = (data: VaultData): CacheState => ({ v: 1, data, cursor: 0, synced: {}, pendingUploads: [] });
const demo = (): VaultData => migrate(normalizeIds(demoVault()));

function login(name: string, password: string, updatedAt = at(0)): LoginItem {
  return { ...(newItem("login") as LoginItem), name, password, createdAt: updatedAt, updatedAt, passwordUpdatedAt: updatedAt };
}
function note(name: string, notes = "", updatedAt = at(0)): NoteItem {
  return { ...(newItem("note") as NoteItem), name, notes, createdAt: updatedAt, updatedAt };
}
const attachment = (): Attachment => ({ id: crypto.randomUUID(), name: "a.txt", size: 3, addedAt: at(0), fileKey: "AAAA" });

/** One simulated device: its cache state, its in-memory vault and a transport to the shared server. */
class Device {
  state: CacheState;
  t: Transport & { calls: Record<string, number>; localRemoved: string[] };
  now = Date.UTC(2026, 11, 12);
  constructor(
    public server: FakeServer,
    public data: VaultData,
    opts: FakeTransportOptions = {},
  ) {
    this.state = initial(data);
    this.t = fakeTransport(server, opts);
  }
  async sync() {
    // The caller's contract: rebase onto the vault as it is now, persist, then remove files.
    const r = await sync(this.state, this.data, this.t, { now: () => this.now });
    const { state, data, removeLocal } = rebase(r, this.data);
    this.state = state;
    this.data = data;
    await applyRemovals(this.t, removeLocal);
    return r.report;
  }
  edit(f: (d: VaultData) => VaultData) {
    this.data = f(this.data);
  }
  item(id: string): VaultItem | undefined {
    return [...this.data.items, ...this.data.trash].find((i) => i.id === id);
  }
}

const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
function synced(d: VaultData) {
  return {
    items: byId(d.items),
    trash: byId(d.trash),
    folders: byId(d.folders),
    collections: byId(d.collections),
    subscriptions: byId(d.subscriptions),
    categories: d.categories,
    breaches: d.breaches,
    baseCurrency: d.settings.baseCurrency,
    rates: d.settings.rates,
  };
}
const replaceItem = (d: VaultData, id: string, f: (i: VaultItem) => VaultItem): VaultData => ({
  ...d,
  items: d.items.map((i) => (i.id === id ? f(i) : i)),
});
const removeItem = (d: VaultData, id: string): VaultData => ({ ...d, items: d.items.filter((i) => i.id !== id), trash: d.trash.filter((i) => i.id !== id) });

describe("sync: two devices", () => {
  it("first sync of a demo vault pushes every record, then is clean", async () => {
    const server = new FakeServer();
    const a = new Device(server, demo());
    const keys = [...split(a.data).keys()];
    expect(keys.some((k) => k.startsWith("subscription:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("folder:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("collection:"))).toBe(true);
    expect(keys).toContain(`prefs:${PREFS_ID}`);

    const r = await a.sync();
    expect(r).toMatchObject({ pushed: keys.length, conflicts: 0, skipped: [], incomplete: false });
    expect(server.records.size).toBe(keys.length);
    for (const k of keys) expect(a.state.synced[k]).toMatchObject({ revision: 1 });
    expect(a.state.cursor).toBe(server.seq);
    expect(a.state.data).toEqual(a.data);
    expect(hasUnsynced(a.state, a.data)).toBe(false);

    const pushes = server.pushLog.length;
    const r2 = await a.sync();
    expect(r2).toMatchObject({ pulled: 0, pushed: 0, conflicts: 0 });
    expect(server.pushLog.length).toBe(pushes);
  });

  it("device B with default prefs joins to an equal vault, keeping A's categories", async () => {
    const server = new FakeServer();
    const a = new Device(server, { ...demo(), categories: ["A-one", "A-two"], settings: { ...demo().settings, baseCurrency: "EUR" } });
    await a.sync();
    const b = new Device(server, { ...emptyVault(), settings: { ...emptyVault().settings, theme: "dark" } });
    const r = await b.sync();
    expect(r.conflicts).toBe(0);
    expect(synced(b.data)).toEqual(synced(a.data));
    expect(b.data.categories).toEqual(["A-one", "A-two"]);
    expect(b.data.settings.baseCurrency).toBe("EUR");
    expect(b.data.settings.theme).toBe("dark"); // device-local
    expect(hasUnsynced(b.state, b.data)).toBe(false);
    // B pushed nothing back (its defaults lost to the server's prefs).
    expect(r.pushed).toBe(0);
    await a.sync();
    expect(a.data.categories).toEqual(["A-one", "A-two"]);
  });

  it("concurrent offline edits of one login: one winner and a history entry on both", async () => {
    const server = new FakeServer();
    const x = login("Mail", "old");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();

    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, password: "from-a", updatedAt: at(10) })));
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, password: "from-b", updatedAt: at(20) })));
    await a.sync();
    const rb = await b.sync();
    expect(rb.conflicts).toBe(1);
    await a.sync();

    for (const dev of [a, b]) {
      const i = dev.item(x.id) as LoginItem;
      expect(i.password).toBe("from-b");
      expect(i.passwordHistory).toEqual([{ password: "from-a", date: at(10) }]);
      expect(hasUnsynced(dev.state, dev.data)).toBe(false);
    }
    expect(synced(a.data)).toEqual(synced(b.data));
  });

  it("edit vs delete: the edit wins and the item is revived on both", async () => {
    const server = new FakeServer();
    const x = note("N", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();

    a.edit((d) => removeItem(d, x.id));
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "v2", updatedAt: at(5) })));
    await a.sync();
    expect(server.records.get(x.id)!.deleted).toBe(true);
    await b.sync(); // pulls the tombstone while dirty: edit wins, re-pushed on the tombstone's revision
    expect(server.records.get(x.id)).toMatchObject({ deleted: false, revision: 3 });
    await a.sync();
    expect((a.item(x.id) as NoteItem).notes).toBe("v2");
    expect((b.item(x.id) as NoteItem).notes).toBe("v2");
  });

  it("delete vs edit pushed first: the deleting device takes the edit", async () => {
    const server = new FakeServer();
    const x = note("N", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "v2", updatedAt: at(5) })));
    await b.sync();
    a.edit((d) => removeItem(d, x.id));
    await a.sync();
    expect((a.item(x.id) as NoteItem).notes).toBe("v2");
    expect(server.records.get(x.id)).toMatchObject({ deleted: false, revision: 2 });
  });
});

describe("sync: paging and batching", () => {
  it("a 1001-record vault pushes in batches and pages on pull (resume=1 on continuation)", async () => {
    const server = new FakeServer();
    const items = Array.from({ length: 1001 }, (_, n) => note(`n${n}`));
    const a = new Device(server, { ...emptyVault(), items });
    const r = await a.sync();
    expect(r.pushed).toBe(1002);
    expect(server.pushLog.map((b) => b.length)).toEqual([500, 500, 2]);

    const b = new Device(server, emptyVault());
    server.pullLog.length = 0;
    await b.sync();
    expect(b.data.items.length).toBe(1001);
    expect(server.pullLog[0]).toEqual({ since: 0, resume: false });
    expect(server.pullLog[1]).toMatchObject({ resume: true });
    expect(server.pullLog[1].since).toBeGreaterThan(0);
    expect(b.state.cursor).toBe(server.seq);
    expect(synced(b.data)).toEqual(synced(a.data));
  });

  it("600 changes go in two push batches", async () => {
    const server = new FakeServer();
    const a = new Device(server, emptyVault());
    await a.sync();
    a.edit((d) => ({ ...d, items: Array.from({ length: 600 }, (_, n) => note(`n${n}`)) }));
    const before = server.pushLog.length;
    const r = await a.sync();
    expect(r.pushed).toBe(600);
    expect(server.pushLog.slice(before).map((b) => b.length)).toEqual([500, 100]);
  });

  it("keeps each push body at most 3.5 MB", async () => {
    const server = new FakeServer();
    const big = "x".repeat(900_000);
    const a = new Device(server, { ...emptyVault(), items: Array.from({ length: 6 }, (_, n) => note(`n${n}`, big)) });
    const r = await a.sync();
    expect(r.pushed).toBe(7);
    expect(r.error).toBeUndefined();
    expect(server.pushLog.length).toBeGreaterThanOrEqual(2);
    for (const b of server.pushLog) expect(JSON.stringify({ changes: b }).length).toBeLessThanOrEqual(3.5 * 1024 * 1024);
  });

  it("skips and reports a record whose ciphertext would exceed 1 MB, pushes the rest", async () => {
    const server = new FakeServer();
    const huge = note("huge", "x".repeat(1024 * 1024));
    const ok = note("ok");
    const a = new Device(server, { ...emptyVault(), items: [huge, ok] });
    const r = await a.sync();
    expect(r.skipped).toEqual([`too_large:${huge.id}`]);
    expect(server.records.has(huge.id)).toBe(false);
    expect(server.records.has(ok.id)).toBe(true);
    expect(a.item(huge.id)).toBeDefined(); // kept locally
    expect(hasUnsynced(a.state, a.data)).toBe(true);
  });
});

describe("sync: full resync and synthetic tombstones", () => {
  it("full resync (purgedSeq above cursor) drops server-deleted records and keeps a local unsynced edit", async () => {
    const server = new FakeServer();
    const gone = note("gone");
    const kept = note("kept", "v1");
    const a = new Device(server, { ...emptyVault(), items: [gone, kept] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => removeItem(d, gone.id));
    await b.sync();
    server.purgeTombstones();
    expect(server.purgedSeq).toBeGreaterThan(a.state.cursor);

    a.edit((d) => replaceItem(d, kept.id, (i) => ({ ...i, notes: "v2", updatedAt: at(9) })));
    server.pullLog.length = 0;
    const r = await a.sync();
    expect(server.pullLog[0]).toEqual({ since: expect.any(Number), resume: false });
    expect(a.item(gone.id)).toBeUndefined();
    expect(a.state.synced[`item:${gone.id}`]).toBeUndefined();
    expect((a.item(kept.id) as NoteItem).notes).toBe("v2");
    expect(r.pushed).toBe(1);
    expect(server.records.get(kept.id)).toMatchObject({ revision: 2 });
    await b.sync();
    expect((b.item(kept.id) as NoteItem).notes).toBe("v2");
  });

  it("a synthetic revision-0 conflict is re-pushed as base 0 when the record is still local", async () => {
    const server = new FakeServer();
    const x = note("x", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => removeItem(d, x.id));
    await b.sync();
    server.purgeTombstones();
    expect(server.records.has(x.id)).toBe(false);

    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "v2", updatedAt: at(9) })));
    const before = server.pushLog.length;
    await a.sync();
    const sent = server.pushLog.slice(before).flat().filter((c) => c.id === x.id);
    expect(sent.map((c) => c.baseRevision)).toEqual([1, 0]);
    expect(server.records.get(x.id)).toMatchObject({ deleted: false, revision: 1 });
    expect(a.state.synced[`item:${x.id}`]).toMatchObject({ revision: 1 });
    await b.sync();
    expect((b.item(x.id) as NoteItem).notes).toBe("v2");
  });
});

describe("sync: robustness", () => {
  it("dropping the returned state after a push converges on the next run without loss or duplicate history", async () => {
    const server = new FakeServer();
    const x = login("Mail", "p1");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const old = a.state;
    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, password: "p2", passwordHistory: [{ password: "p1", date: at(1) }], updatedAt: at(2) })));
    const edited = a.data;
    await a.sync(); // server accepted; pretend the caller crashed before saving
    expect(server.records.get(x.id)!.revision).toBe(2);

    a.state = old;
    a.data = edited;
    const pushes = server.pushLog.length;
    const r = await a.sync();
    expect(r.pushed).toBe(0);
    expect(server.pushLog.length).toBe(pushes);
    expect(a.state.synced[`item:${x.id}`]).toMatchObject({ revision: 2 });
    const i = a.item(x.id) as LoginItem;
    expect(i.password).toBe("p2");
    expect(i.passwordHistory).toEqual([{ password: "p1", date: at(1) }]);
    expect(hasUnsynced(a.state, a.data)).toBe(false);
  });

  it("an undecryptable pulled record keeps the previous synced entry and is reported, never deleted", async () => {
    const server = new FakeServer();
    const x = note("x", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const failOpen = new Set<string>();
    const b = new Device(server, emptyVault(), { failOpen });
    await b.sync();
    const prev = b.state.synced[`item:${x.id}`];

    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "v2", updatedAt: at(5) })));
    await a.sync();
    failOpen.add(x.id);
    const r = await b.sync();
    expect(r.skipped).toEqual([`decrypt_failed:${x.id}`]);
    expect(b.state.synced[`item:${x.id}`]).toEqual(prev);
    expect((b.item(x.id) as NoteItem).notes).toBe("v1");
    expect(server.records.get(x.id)).toMatchObject({ deleted: false, revision: 2 });
  });

  it("canonicalises pulled plains (no echo push) and skips ones that are not a JSON object", async () => {
    const server = new FakeServer();
    const a = new Device(server, emptyVault());
    await a.sync();
    const x = note("x");
    // Another client's key order: not canonical.
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(x).reverse()));
    server.write({ kind: "item", id: x.id, plain: reordered });
    const bad = crypto.randomUUID();
    server.write({ kind: "item", id: bad, plain: "[1,2]" });
    const pushes = server.pushLog.length;
    const r = await a.sync();
    expect(r.skipped).toEqual([`invalid_record:${bad}`]);
    expect(a.item(x.id)).toEqual(x);
    expect(server.pushLog.length).toBe(pushes);
    expect(hasUnsynced(a.state, a.data)).toBe(false);
  });

  it("a second sync while one runs returns the same promise", async () => {
    const server = new FakeServer();
    const a = new Device(server, demo());
    const p1 = sync(a.state, a.data, a.t);
    const p2 = sync(a.state, a.data, a.t);
    expect(p2).toBe(p1);
    await p1;
    const p3 = sync(a.state, a.data, a.t);
    expect(p3).not.toBe(p1);
    await p3;
  });

  it("stops after 5 rounds and reports incomplete", async () => {
    const server = new FakeServer();
    const x = note("x", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "mine", updatedAt: at(100) })));
    // Another device writes an older edit right before every push: every push conflicts.
    const inner = a.t.push.bind(a.t);
    let n = 0;
    a.t.push = async (changes) => {
      server.write({ kind: "item", id: x.id, plain: JSON.stringify({ ...x, notes: `other${n++}`, updatedAt: at(1) }) });
      return inner(changes);
    };
    const r = await a.sync();
    expect(r.incomplete).toBe(true);
    expect(n).toBe(5);
    expect((a.item(x.id) as NoteItem).notes).toBe("mine");
  });

  it("a failing push returns the progress so far with the error", async () => {
    const server = new FakeServer();
    const a = new Device(server, { ...emptyVault(), items: Array.from({ length: 600 }, (_, n) => note(`n${n}`)) });
    const inner = a.t.push.bind(a.t);
    let n = 0;
    a.t.push = async (changes) => {
      if (n++ === 1) throw "network";
      return inner(changes);
    };
    const r = await a.sync();
    expect(r).toMatchObject({ pushed: 500, incomplete: true, error: "network" });
    expect(Object.values(a.state.synced).filter((e) => e.revision === 1).length).toBe(500);
    expect(hasUnsynced(a.state, a.data)).toBe(true);
    const r2 = await a.sync();
    expect(r2).toMatchObject({ pushed: 101, incomplete: false });
    expect(hasUnsynced(a.state, a.data)).toBe(false);
  });
});

describe("sync: attachments", () => {
  it("uploads a pending attachment before pushing its item; a failed upload holds the item back", async () => {
    const server = new FakeServer();
    const att = attachment();
    const x = { ...note("x"), attachments: [att] };
    const failUpload = new Set([att.id]);
    const fresh = new Device(server, { ...emptyVault(), items: [x] }, { failUpload });
    fresh.state = { ...fresh.state, pendingUploads: [att.id] };
    const r = await fresh.sync();
    expect(r.skipped).toEqual([`attachment_failed:${x.id}`]);
    expect(fresh.state.pendingUploads).toEqual([att.id]);
    expect(hasUnsynced(fresh.state, fresh.data)).toBe(true);
    expect(fresh.item(x.id)).toBeDefined();

    failUpload.clear();
    const r2 = await fresh.sync();
    expect(r2.skipped).toEqual([]);
    expect(server.attachments.has(att.id)).toBe(true);
    expect(fresh.state.pendingUploads).toEqual([]);
    expect(hasUnsynced(fresh.state, fresh.data)).toBe(false);
  });

  it("pushes the item only after its attachment upload succeeded", async () => {
    const server = new FakeServer();
    const a = new Device(server, emptyVault());
    await a.sync();
    const att = attachment();
    const x = { ...note("x"), attachments: [att] };
    const order: string[] = [];
    const up = a.t.uploadAttachment.bind(a.t);
    const push = a.t.push.bind(a.t);
    a.t.uploadAttachment = async (id) => (order.push(`upload:${id}`), up(id));
    a.t.push = async (ch) => (order.push(`push:${ch.map((c) => c.id).join(",")}`), push(ch));
    a.edit((d) => ({ ...d, items: [x] }));
    a.state = { ...a.state, pendingUploads: [att.id] };
    await a.sync();
    expect(order).toEqual([`upload:${att.id}`, `push:${x.id}`]);
  });

  it("drops a pending id no item references any more", async () => {
    const server = new FakeServer();
    const a = new Device(server, emptyVault());
    a.state = { ...a.state, pendingUploads: [crypto.randomUUID()] };
    await a.sync();
    expect(a.state.pendingUploads).toEqual([]);
    expect(a.t.calls.uploadAttachment).toBeUndefined();
  });

  it("removes an attachment from the server after the item push that dropped it", async () => {
    const server = new FakeServer();
    const att = attachment();
    const keep = attachment();
    const x = { ...note("x"), attachments: [att, keep] };
    const y = { ...note("y"), attachments: [] };
    const a = new Device(server, { ...emptyVault(), items: [x, y] });
    a.state = { ...a.state, pendingUploads: [att.id, keep.id] };
    await a.sync();
    expect(server.attachments.size).toBe(2);

    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, attachments: [keep], updatedAt: at(3) })));
    await a.sync();
    expect(server.attachments.has(att.id)).toBe(false);
    expect(server.attachments.has(keep.id)).toBe(true);

    // Purging the item from the trash removes its attachments too.
    a.edit((d) => removeItem(d, x.id));
    await a.sync();
    expect(server.attachments.has(keep.id)).toBe(false);
  });

  it("ignores a failing removal", async () => {
    const server = new FakeServer();
    const att = attachment();
    const x = { ...note("x"), attachments: [att] };
    const a = new Device(server, { ...emptyVault(), items: [x] });
    a.state = { ...a.state, pendingUploads: [att.id] };
    await a.sync();
    a.t.removeAttachment = async () => {
      throw "network";
    };
    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, attachments: [], updatedAt: at(3) })));
    const r = await a.sync();
    expect(r.error).toBeUndefined();
    expect(r.incomplete).toBe(false);
    expect(hasUnsynced(a.state, a.data)).toBe(false);
  });

  it("orphan reconcile removes unreferenced attachments older than 24 h only", async () => {
    const server = new FakeServer();
    const live = attachment();
    const trashed = attachment();
    const x = { ...note("x"), attachments: [live] };
    const t = { ...note("t"), attachments: [trashed], deletedAt: at(1) };
    const a = new Device(server, { ...emptyVault(), items: [x], trash: [t] });
    const now = a.now;
    const old = new Date(now - 2 * DAY).toISOString();
    const young = new Date(now - DAY / 2).toISOString();
    const orphanOld = crypto.randomUUID();
    const orphanYoung = crypto.randomUUID();
    for (const [id, createdAt] of [
      [live.id, old],
      [trashed.id, old],
      [orphanOld, old],
      [orphanYoung, young],
    ]) {
      server.attachments.set(id, { id, size: 1, status: "complete", createdAt });
    }
    await a.sync();
    expect([...server.attachments.keys()].sort()).toEqual([live.id, trashed.id, orphanYoung].sort());
    expect(a.t.calls.listAttachments).toBe(1);
  });

  it("skips orphan reconcile when a pulled record could not be decrypted", async () => {
    const server = new FakeServer();
    const att = attachment();
    const x = { ...note("x"), attachments: [att] };
    const a = new Device(server, { ...emptyVault(), items: [x] });
    a.state = { ...a.state, pendingUploads: [att.id] };
    await a.sync();
    server.attachments.get(att.id)!.createdAt = new Date(a.now - 2 * DAY).toISOString();
    const failOpen = new Set([x.id]);
    const b = new Device(server, emptyVault(), { failOpen });
    b.now = a.now;
    const r = await b.sync();
    expect(r.skipped).toEqual([`decrypt_failed:${x.id}`]);
    expect(r.incomplete).toBe(false);
    expect(b.t.calls.listAttachments).toBeUndefined();
    expect(server.attachments.has(att.id)).toBe(true);
    // The failure came from a full resync: the cursor stays at 0, the marker is persisted.
    expect(b.state.cursor).toBe(0);
    expect(b.state.undecryptable).toEqual([`item:${x.id}`]);

    // The next run retries the open and still must not reconcile.
    const opens = b.t.calls.open;
    const r2 = await b.sync();
    expect(b.t.calls.open).toBeGreaterThan(opens);
    expect(r2.skipped).toEqual([`decrypt_failed:${x.id}`]);
    expect(b.t.calls.listAttachments).toBeUndefined();
    expect(server.attachments.has(att.id)).toBe(true);

    // Once it opens, the record arrives and reconcile runs (and keeps the referenced file).
    failOpen.clear();
    const r3 = await b.sync();
    expect(r3.skipped).toEqual([]);
    expect(b.item(x.id)).toBeDefined();
    expect(b.state.undecryptable).toEqual([]);
    expect(b.state.cursor).toBe(server.seq);
    expect(b.t.calls.listAttachments).toBe(1);
    expect(server.attachments.has(att.id)).toBe(true);
  });

  it("an incremental pull holds the cursor below a record that fails, still applies later ones, and retries", async () => {
    const server = new FakeServer();
    const x = note("x", "v1");
    const y = note("y", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x, y] });
    await a.sync();
    const failOpen = new Set<string>();
    const b = new Device(server, emptyVault(), { failOpen });
    await b.sync();

    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "v2", updatedAt: at(5) })));
    await a.sync();
    failOpen.add(x.id);
    const r = await b.sync();
    expect(r).toMatchObject({ skipped: [`decrypt_failed:${x.id}`], incomplete: false });
    expect(b.state.cursor).toBe(server.records.get(x.id)!.seq - 1);

    a.edit((d) => replaceItem(d, y.id, (i) => ({ ...i, notes: "v2", updatedAt: at(6) })));
    await a.sync();
    const r2 = await b.sync();
    expect(r2.skipped).toEqual([`decrypt_failed:${x.id}`]);
    expect((b.item(y.id) as NoteItem).notes).toBe("v2");
    expect((b.item(x.id) as NoteItem).notes).toBe("v1");
    expect(b.state.cursor).toBe(server.records.get(x.id)!.seq - 1);

    failOpen.clear();
    const r3 = await b.sync();
    expect(r3.skipped).toEqual([]);
    expect((b.item(x.id) as NoteItem).notes).toBe("v2");
    expect(b.state.cursor).toBe(server.seq);
    expect(hasUnsynced(b.state, b.data)).toBe(false);
  });

  it("a crash after upload and push leaves no stuck pending upload", async () => {
    const server = new FakeServer();
    const att = attachment();
    const x = { ...note("x"), attachments: [att] };
    const a = new Device(server, { ...emptyVault(), items: [x] });
    a.state = { ...a.state, pendingUploads: [att.id] };
    const old = a.state;
    const data = a.data;
    await a.sync(); // uploaded and pushed; the caller never saved the result
    expect(server.attachments.has(att.id)).toBe(true);
    a.state = old;
    a.data = data;
    const r = await a.sync();
    expect(r.pushed).toBe(0);
    expect(a.state.pendingUploads).toEqual([]);
    expect(hasUnsynced(a.state, a.data)).toBe(false);
  });

  it("deletes the local copy of attachments dropped by pulled changes and of unreferenced pending ids", async () => {
    const server = new FakeServer();
    const att1 = attachment();
    const att2 = attachment();
    const x = { ...note("x"), attachments: [att1] };
    const y = { ...note("y"), attachments: [att2] };
    const a = new Device(server, { ...emptyVault(), items: [x, y] });
    a.state = { ...a.state, pendingUploads: [att1.id, att2.id] };
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();

    a.edit((d) => removeItem(replaceItem(d, x.id, (i) => ({ ...i, attachments: [], updatedAt: at(3) })), y.id));
    await a.sync();
    await b.sync();
    expect(b.t.localRemoved.sort()).toEqual([att1.id, att2.id].sort());

    const stray = crypto.randomUUID();
    b.state = { ...b.state, pendingUploads: [stray] };
    await b.sync();
    expect(b.t.localRemoved).toContain(stray);
    expect(b.state.pendingUploads).toEqual([]);
  });
});

describe("sync: conflict keeps attachments (D12)", () => {
  it("an attachment added offline survives a losing conflict: kept, uploaded, referenced on both", async () => {
    const server = new FakeServer();
    const x = note("x");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();

    const att = attachment();
    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, attachments: [att], updatedAt: at(10) })));
    a.state = { ...a.state, pendingUploads: [att.id] };
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "from-b", updatedAt: at(20) })));
    await b.sync();
    const r = await a.sync();
    expect(r.error).toBeUndefined();
    await b.sync();

    expect(a.t.localRemoved).not.toContain(att.id);
    expect(server.attachments.has(att.id)).toBe(true);
    expect(a.state.pendingUploads).toEqual([]);
    for (const dev of [a, b]) {
      const i = dev.item(x.id)!;
      expect(i.notes).toBe("from-b");
      expect(i.attachments.map((t) => t.id)).toEqual([att.id]);
      expect(hasUnsynced(dev.state, dev.data)).toBe(false);
    }
  });

  it("never deletes the local copy of a pending upload a conflict dropped (unparseable server copy)", async () => {
    const server = new FakeServer();
    const x = note("x");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const att = attachment();
    a.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, attachments: [att], updatedAt: at(10) })));
    a.state = { ...a.state, pendingUploads: [att.id] };
    // Another device's edit the merge cannot union (not an object with attachments): it wins outright.
    server.write({ kind: "item", id: x.id, plain: JSON.stringify({ ...x, attachments: "broken", notes: "other", updatedAt: at(20) }) });
    await a.sync();
    expect(a.t.localRemoved).not.toContain(att.id);
  });
});

describe("rebase", () => {
  it("resolves an edit made during the run against the remote change the run brought in", async () => {
    const server = new FakeServer();
    const x = login("Mail", "p");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, password: "pb", updatedAt: at(10) })));
    await b.sync();

    const snapshot = a.data;
    const running = sync(a.state, snapshot, a.t);
    const current = replaceItem(snapshot, x.id, (i) => ({ ...i, password: "pa", updatedAt: at(20) }));
    const res = await running;
    expect((res.data.items[0] as LoginItem).password).toBe("pb");
    const { state, data } = rebase(res, current);
    const i = data.items.find((v) => v.id === x.id) as LoginItem;
    expect(i.password).toBe("pa");
    expect(i.passwordHistory).toEqual([{ password: "pb", date: at(10) }]);
    expect(state.data).toEqual(data);
    expect(hasUnsynced(state, data)).toBe(true);

    a.state = state;
    a.data = data;
    await a.sync();
    expect(server.records.get(x.id)!.revision).toBe(3);
    await b.sync();
    expect((b.item(x.id) as LoginItem).passwordHistory).toEqual([{ password: "pb", date: at(10) }]);
  });

  it("keeps an edit of a key the run did not touch, and the next sync pushes it", async () => {
    const server = new FakeServer();
    const x = note("x", "v1");
    const y = note("y", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x, y] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "remote", updatedAt: at(5) })));
    await b.sync();

    const snapshot = a.data;
    const res = await sync(a.state, snapshot, a.t);
    const current = replaceItem(snapshot, y.id, (i) => ({ ...i, notes: "local", updatedAt: at(6) }));
    const { state, data } = rebase(res, current);
    expect((data.items.find((i) => i.id === x.id) as NoteItem).notes).toBe("remote");
    expect((data.items.find((i) => i.id === y.id) as NoteItem).notes).toBe("local");
    a.state = state;
    a.data = data;
    const r = await a.sync();
    expect(r.pushed).toBe(1);
    expect(server.plain(y.id)).toContain('"notes":"local"');
  });

  it("handles deletions both ways and attachments added during the run", async () => {
    const server = new FakeServer();
    const x = note("x");
    const y = note("y");
    const a = new Device(server, { ...emptyVault(), items: [x, y] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => removeItem(d, x.id));
    await b.sync();

    const snapshot = a.data;
    const res = await sync(a.state, snapshot, a.t);
    expect(res.data.items.map((i) => i.id)).toEqual([y.id]);
    const att = attachment();
    // During the run: x edited (vs the remote delete: the edit wins), y deleted, z added with a file.
    const z = { ...note("z"), attachments: [att] };
    const current: VaultData = {
      ...snapshot,
      items: [...snapshot.items.filter((i) => i.id !== y.id).map((i) => (i.id === x.id ? { ...i, notes: "kept", updatedAt: at(9) } : i)), z],
    };
    const { state, data } = rebase(res, current);
    expect(data.items.map((i) => i.id).sort()).toEqual([x.id, z.id].sort());
    expect(state.pendingUploads).toEqual([att.id]);
  });

  it("without edits during the run equals the result", async () => {
    const server = new FakeServer();
    const a = new Device(server, demo());
    const snapshot = a.data;
    const res = await sync(a.state, snapshot, a.t);
    const { state, data, removeLocal } = rebase(res, snapshot);
    expect(data).toEqual(res.data);
    expect(state).toEqual(res.state);
    expect(removeLocal).toEqual([]);
  });

  it("a joined call rebases from the run's snapshot: an edit made before joining is kept", async () => {
    const server = new FakeServer();
    const x = note("x", "v1");
    const y = note("y", "v1");
    const a = new Device(server, { ...emptyVault(), items: [x, y] });
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, notes: "remote", updatedAt: at(5) })));
    await b.sync();

    const first = sync(a.state, a.data, a.t); // e.g. the focus trigger
    const att = attachment();
    // The user edits y (adding a file), then the save trigger joins the running sync.
    const edited = replaceItem(a.data, y.id, (i) => ({ ...i, notes: "mine", attachments: [att], updatedAt: at(6) }));
    const joined = sync(a.state, edited, a.t);
    expect(joined).toBe(first);
    const res = await joined;
    expect(res.snapshot).not.toBe(edited);
    const { state, data } = rebase(res, edited);
    expect((data.items.find((i) => i.id === y.id) as NoteItem).notes).toBe("mine");
    expect((data.items.find((i) => i.id === x.id) as NoteItem).notes).toBe("remote");
    expect(state.pendingUploads).toEqual([att.id]);
    expect(hasUnsynced(state, data)).toBe(true);
  });

  it("does not list a dropped local file the rebased vault still references", async () => {
    const server = new FakeServer();
    const att = attachment();
    const x = { ...note("x"), attachments: [att] };
    const a = new Device(server, { ...emptyVault(), items: [x] });
    a.state = { ...a.state, pendingUploads: [att.id] };
    await a.sync();
    const b = new Device(server, emptyVault());
    await b.sync();
    b.edit((d) => replaceItem(d, x.id, (i) => ({ ...i, attachments: [], updatedAt: at(3) })));
    await b.sync();

    const snapshot = a.data;
    const res = await sync(a.state, snapshot, a.t);
    expect(res.dropLocal).toEqual([att.id]);
    // While the run was in flight the user edited x, keeping the file (newer than b's edit).
    const current = replaceItem(snapshot, x.id, (i) => ({ ...i, name: "renamed", updatedAt: at(9) }));
    const { data, removeLocal } = rebase(res, current);
    expect(data.items[0].attachments.map((v) => v.id)).toEqual([att.id]);
    expect(removeLocal).toEqual([]);

    // Without the concurrent edit, the file is listed for removal.
    expect(rebase(res, snapshot).removeLocal).toEqual([att.id]);
  });

  it("re-adds a pending id the run dropped when the rebased vault references it", async () => {
    const server = new FakeServer();
    const a = new Device(server, emptyVault());
    await a.sync();
    const att = attachment();
    a.state = { ...a.state, pendingUploads: [att.id] };
    const snapshot = a.data; // the item referencing it is not in the run's vault yet
    const res = await sync(a.state, snapshot, a.t);
    expect(res.state.pendingUploads).toEqual([]);
    const current: VaultData = { ...snapshot, items: [{ ...note("x"), attachments: [att] }] };
    const { state, removeLocal } = rebase(res, current);
    expect(state.pendingUploads).toEqual([att.id]);
    expect(removeLocal).toEqual([]);
  });
});

describe("single-flight", () => {
  it("is per Transport", async () => {
    const server = new FakeServer();
    const a = new Device(server, emptyVault());
    const b = new Device(server, emptyVault());
    const p1 = sync(a.state, a.data, a.t);
    const p2 = sync(b.state, b.data, b.t);
    expect(p2).not.toBe(p1);
    await Promise.all([p1, p2]);
  });
});

describe("hasUnsynced", () => {
  it("is true for local edits, local deletes, new records and pending uploads", async () => {
    const server = new FakeServer();
    const x = note("x");
    const a = new Device(server, { ...emptyVault(), items: [x] });
    expect(hasUnsynced(a.state, a.data)).toBe(true);
    await a.sync();
    expect(hasUnsynced(a.state, a.data)).toBe(false);
    expect(hasUnsynced(a.state, replaceItem(a.data, x.id, (i) => ({ ...i, name: "y" })))).toBe(true);
    expect(hasUnsynced(a.state, removeItem(a.data, x.id))).toBe(true);
    expect(hasUnsynced(a.state, { ...a.data, items: [...a.data.items, note("z")] })).toBe(true);
    expect(hasUnsynced(a.state, { ...a.data, categories: ["other"] })).toBe(true);
    expect(hasUnsynced({ ...a.state, pendingUploads: ["p"] }, a.data)).toBe(true);
    // Fails closed when the vault cannot be split.
    expect(hasUnsynced(a.state, { ...a.data, items: [{ ...note("bad"), id: "not-a-uuid" }] })).toBe(true);
    // Device-local settings are not unsynced changes.
    expect(hasUnsynced(a.state, { ...a.data, settings: { ...a.data.settings, theme: "dark" } })).toBe(false);
  });
});
