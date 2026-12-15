import { describe, expect, it } from "vitest";
import { DEFAULT_SERVER } from "./api";
import { legalLinks } from "./links";

describe("legalLinks", () => {
  it("points at the published texts in the user's language", () => {
    expect(legalLinks(DEFAULT_SERVER, "tr")).toEqual({
      terms: "https://keyra.live/tr/terms",
      privacy: "https://keyra.live/tr/account-privacy",
    });
    expect(legalLinks(DEFAULT_SERVER, "en")?.privacy).toBe("https://keyra.live/en/account-privacy");
  });

  it("recognises the hosted server however it is typed", () => {
    for (const s of [`${DEFAULT_SERVER}/`, ` ${DEFAULT_SERVER} `, DEFAULT_SERVER.toUpperCase()]) {
      expect(legalLinks(s, "en"), s).not.toBeNull();
    }
  });

  it("shows nothing for a self-hosted server, which has its own operator", () => {
    for (const s of ["https://keyra.example.com", "http://localhost:8787", `${DEFAULT_SERVER}.evil.example`, "", "not a url"]) {
      expect(legalLinks(s, "en"), s).toBeNull();
    }
  });
});
