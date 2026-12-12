import { describe, expect, it } from "vitest";
import { canonicalJson } from "./records";
import { resolve, type Side } from "./merge";

const login = (password: string, updatedAt: string, extra: Record<string, unknown> = {}) =>
  canonicalJson({ type: "login", id: "i1", password, passwordHistory: [], updatedAt, ...extra });
const edit = (plain: string): Side => ({ deleted: false, plain });
const tomb: Side = { deleted: true };
const hist = (r: { plain?: string }) => JSON.parse(r.plain!).passwordHistory;

describe("resolve", () => {
  it("later updatedAt wins, both directions", () => {
    const a = login("a", "2026-01-01T00:00:00.000Z");
    const b = login("a", "2026-01-02T00:00:00.000Z");
    expect(resolve("item", edit(b), edit(a))).toEqual({ winner: "local", plain: b, changed: false });
    expect(resolve("item", edit(a), edit(b))).toEqual({ winner: "server", plain: b, changed: false });
  });

  it("equal instants -> server, with different precision compared as instants", () => {
    const l = canonicalJson({ id: "f", name: "L", updatedAt: "2026-01-01T00:00:00Z" });
    const s = canonicalJson({ id: "f", name: "S", updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(resolve("folder", edit(l), edit(s)).winner).toBe("server");
    const later = canonicalJson({ id: "f", name: "L", updatedAt: "2026-01-01T00:00:00.5Z" });
    expect(resolve("folder", edit(later), edit(s)).winner).toBe("local");
  });

  it("appends loser password to winner history, flagged changed", () => {
    const local = login("new", "2026-02-01T00:00:00.000Z");
    const server = login("old", "2026-01-01T00:00:00.000Z");
    const r = resolve("item", edit(local), edit(server));
    expect(r.winner).toBe("local");
    expect(r.changed).toBe(true);
    expect(hist(r)).toEqual([{ password: "old", date: "2026-01-01T00:00:00.000Z" }]);
    expect(r.plain).toBe(canonicalJson(JSON.parse(r.plain!)));
  });

  it("server winner also gets appended history and changed", () => {
    const local = login("old", "2026-01-01T00:00:00.000Z");
    const server = login("new", "2026-02-01T00:00:00.000Z");
    const r = resolve("item", edit(local), edit(server));
    expect(r.winner).toBe("server");
    expect(r.changed).toBe(true);
    expect(hist(r)).toHaveLength(1);
  });

  it("does not duplicate on re-resolve", () => {
    const local = login("new", "2026-02-01T00:00:00.000Z");
    const server = login("old", "2026-01-01T00:00:00.000Z");
    const first = resolve("item", edit(local), edit(server));
    const second = resolve("item", edit(first.plain!), edit(server));
    expect(second.plain).toBe(first.plain);
    expect(second.changed).toBe(false);
  });

  it("no append when passwords equal or empty", () => {
    const a = login("same", "2026-02-01T00:00:00.000Z");
    const b = login("same", "2026-01-01T00:00:00.000Z");
    expect(resolve("item", edit(a), edit(b)).changed).toBe(false);
    const c = login("", "2026-01-01T00:00:00.000Z");
    expect(resolve("item", edit(a), edit(c)).changed).toBe(false);
  });

  it("caps history at 10 keeping newest", () => {
    const h = Array.from({ length: 10 }, (_, n) => ({ password: `p${n}`, date: "2025-01-01T00:00:00.000Z" }));
    const local = login("new", "2026-02-01T00:00:00.000Z", { passwordHistory: h });
    const server = login("old", "2026-01-01T00:00:00.000Z");
    const r = resolve("item", edit(local), edit(server));
    expect(hist(r)).toHaveLength(10);
    expect(hist(r)[9].password).toBe("old");
    expect(hist(r)[0].password).toBe("p1");
  });

  it("tombstone vs edit: edit wins regardless of time", () => {
    const e = login("a", "2000-01-01T00:00:00.000Z");
    expect(resolve("item", tomb, edit(e))).toEqual({ winner: "server", plain: e, changed: false });
    expect(resolve("item", edit(e), tomb)).toEqual({ winner: "local", plain: e, changed: false });
  });

  it("both tombstones -> server", () => {
    expect(resolve("item", tomb, tomb)).toEqual({ winner: "server", changed: false });
  });

  it("trash deletedAt is an ordinary edit", () => {
    const trashed = login("a", "2026-03-01T00:00:00.000Z", { deletedAt: "2026-03-01T00:00:00.000Z" });
    const live = login("a", "2026-02-01T00:00:00.000Z");
    expect(resolve("item", edit(trashed), edit(live)).winner).toBe("local");
    expect(resolve("item", edit(live), edit(trashed)).winner).toBe("server");
  });

  it("missing or unparseable updatedAt is the epoch", () => {
    const none = canonicalJson({ id: "f", name: "x" });
    const bad = canonicalJson({ id: "f", name: "x", updatedAt: "nope" });
    const real = canonicalJson({ id: "f", name: "x", updatedAt: "1970-01-01T00:00:00.001Z" });
    expect(resolve("folder", edit(real), edit(none)).winner).toBe("local");
    expect(resolve("folder", edit(none), edit(bad)).winner).toBe("server");
  });

  it("unparseable JSON loses; both broken -> server", () => {
    const ok = login("a", "2000-01-01T00:00:00.000Z");
    expect(resolve("item", edit("{oops"), edit(ok)).winner).toBe("server");
    expect(resolve("item", edit(ok), edit("{oops")).winner).toBe("local");
    expect(resolve("item", edit("{a"), edit("{b")).winner).toBe("server");
  });
});
