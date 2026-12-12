import { describe, expect, it } from "vitest";
import { emptyVault } from "../defaults";
import { freshCache, parseCache, serializeCache } from "./cache";

describe("account cache JSON", () => {
  it("an empty cache (just signed in) is a fresh state", () => {
    const s = parseCache("");
    expect(s).toMatchObject({ v: 1, cursor: 0, synced: {}, pendingUploads: [] });
    expect(s.data.items).toEqual([]);
  });

  it("round-trips the engine state", () => {
    const state = { ...freshCache(), cursor: 7, synced: { "item:x": { revision: 2, plain: "{}" } }, pendingUploads: ["a"], undecryptable: ["item:y"] };
    const back = parseCache(serializeCache(state, emptyVault()));
    expect(back.cursor).toBe(7);
    expect(back.synced).toEqual(state.synced);
    expect(back.pendingUploads).toEqual(["a"]);
    expect(back.undecryptable).toEqual(["item:y"]);
  });

  it.each([
    ["not json", "{"],
    ["null", "null"],
    ["wrong version", JSON.stringify({ ...freshCache(), v: 2 })],
    ["a bare vault", JSON.stringify(emptyVault())],
    ["no cursor", JSON.stringify({ ...freshCache(), cursor: undefined })],
    ["bad synced entry", JSON.stringify({ ...freshCache(), synced: { k: { plain: "x" } } })],
    ["bad pending", JSON.stringify({ ...freshCache(), pendingUploads: [1] })],
  ])("refuses %s instead of treating it as empty", (_, json) => {
    expect(() => parseCache(json)).toThrow("invalid_cache");
  });
});
