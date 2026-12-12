import { describe, expect, it } from "vitest";
import { emptyVault } from "../defaults";
import type { LoginItem, TrashedItem, VaultItem, VaultData } from "../types";
import { freshCache } from "../sync/cache";
import { split } from "../sync/records";
import type { CacheState } from "../sync/engine";
import { staleLocalAttachments, STALE_LOCAL_MS } from "./cleanup";
import { signOutCheck } from "./signout";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const OLD = NOW - STALE_LOCAL_MS - 1;
const A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const C = "16fd2706-8baf-433b-82eb-8c7fada847da";
const D = "886313e1-3b8a-4372-9b90-0c9aee199e5d";
const ITEM1 = "a8098c1a-f86e-41e5-a5c2-d1a3a6f2b4f1";
const ITEM2 = "b8098c1a-f86e-41e5-a5c2-d1a3a6f2b4f2";

function login(id: string, attachments: string[] = [], extra: Partial<LoginItem> = {}): VaultItem {
  return {
    id,
    type: "login",
    name: `item ${id.slice(0, 4)}`,
    folderId: null,
    collectionIds: [],
    favorite: false,
    notes: "",
    fields: [],
    attachments: attachments.map((a) => ({ id: a, name: "f.txt", size: 1, addedAt: "2026-01-01T00:00:00.000Z", fileKey: "k" })),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    username: "u",
    password: "p",
    urls: [],
    totp: "",
    passwordUpdatedAt: "2026-01-01T00:00:00.000Z",
    passwordHistory: [],
    ...extra,
  };
}

function vault(items: VaultItem[] = [], trash: VaultItem[] = []): VaultData {
  const trashed: TrashedItem[] = trash.map((i) => ({ ...i, deletedAt: "2026-12-01T00:00:00.000Z" }));
  return { ...emptyVault(), items, trash: trashed };
}

/** A cache whose server view equals `data` (nothing unsynced). */
function synced(data: VaultData, extra: Partial<CacheState> = {}): CacheState {
  const st = freshCache(data);
  for (const [k, r] of split(data)) st.synced[k] = { revision: 1, plain: r.plain };
  return { ...st, ...extra };
}

describe("staleLocalAttachments", () => {
  it("picks old files no live or trashed item references and no upload waits for", () => {
    const data = vault([login(ITEM1, [A])], [login(ITEM2, [B])]);
    const local = [A, B, C, D].map((id) => ({ id, modifiedMs: OLD }));
    expect(staleLocalAttachments(local, data, [D], NOW)).toEqual([C]);
  });

  it("keeps files younger than 24 hours (another flow may still reference them)", () => {
    const local = [
      { id: C, modifiedMs: NOW - STALE_LOCAL_MS + 1000 },
      { id: D, modifiedMs: OLD },
    ];
    expect(staleLocalAttachments(local, vault(), [], NOW)).toEqual([D]);
  });

  it("keeps everything while some server record could not be opened (its attachments are unknown)", () => {
    expect(staleLocalAttachments([{ id: C, modifiedMs: OLD }], vault(), [], NOW, ["item:x"])).toEqual([]);
  });

  it("keeps files with an unknown age", () => {
    expect(staleLocalAttachments([{ id: C, modifiedMs: null }], vault(), [], NOW)).toEqual([]);
  });
});

describe("signOutCheck", () => {
  it("is clear when the server has everything", () => {
    const data = vault([login(ITEM1)]);
    expect(signOutCheck(synced(data), data, [])).toEqual({ blocked: false });
  });

  it("blocks on an unsynced edit", () => {
    const data = vault([login(ITEM1)]);
    const st = synced(data);
    const edited = vault([login(ITEM1, [], { name: "changed" })]);
    expect(signOutCheck(st, edited, [])).toEqual({ blocked: true, issueOnly: false, count: 1 });
  });

  it("blocks on a pending upload", () => {
    const data = vault([login(ITEM1, [A])]);
    expect(signOutCheck(synced(data, { pendingUploads: [A] }), data, [])).toEqual({ blocked: true, issueOnly: false, count: 1 });
  });

  it("offers sign-out anyway when every blocker is a record sync skipped", () => {
    const base = vault([login(ITEM1), login(ITEM2)]);
    const st = synced(base);
    const edited = vault([login(ITEM1, [A], { name: "too big" }), login(ITEM2)]);
    const issues = [{ id: ITEM1, reason: "too_large" }];
    // The skipped item's pending attachment belongs to the same issue.
    expect(signOutCheck({ ...st, pendingUploads: [A] }, edited, issues)).toEqual({ blocked: true, issueOnly: true, count: 1 });
  });

  it("does not offer it when another change is unsynced too", () => {
    const base = vault([login(ITEM1), login(ITEM2)]);
    const st = synced(base);
    const edited = vault([login(ITEM1, [], { name: "too big" }), login(ITEM2, [], { name: "fine" })]);
    expect(signOutCheck(st, edited, [{ id: ITEM1, reason: "too_large" }])).toEqual({ blocked: true, issueOnly: false, count: 2 });
  });
});
