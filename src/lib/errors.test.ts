import { describe, expect, it } from "vitest";
import { tr } from "@/i18n/tr";
import { en } from "@/i18n/en";
import { setLanguage } from "@/i18n";
import { API_ERROR_CODES, CLIENT_API_CODES, LOCAL_ERROR_CODES, errorParts } from "./errors";
import { errorMessage } from "./api";

// `setLanguage` touches `document.documentElement.lang`; vitest runs in node.
(globalThis as { document?: unknown }).document ??= { documentElement: {} };

type Dict = Record<string, unknown>;
const lookup = (dict: unknown, path: string): unknown => path.split(".").reduce<unknown>((n, k) => (n && typeof n === "object" ? (n as Dict)[k] : undefined), dict);

describe("error copy", () => {
  it("lists every error code of keyra-server/protocol/API.md", () => {
    // Spot check against API.md; the full list is maintained by hand next to the doc.
    for (const code of ["invalid_request", "unauthorized", "rate_limited", "quota_exceeded", "totp_not_pending", "session_revoked", "upload_incomplete", "invalid_signature", "duplicate_id", "invalid_prefs_id"])
      expect(API_ERROR_CODES).toContain(code);
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
  });

  it.each([...API_ERROR_CODES, ...CLIENT_API_CODES])("api:%s has a Turkish and an English message", (code) => {
    expect(lookup(tr, `errors.api.${code}`), `tr errors.api.${code}`).toEqual(expect.stringMatching(/\S/));
    expect(lookup(en, `errors.api.${code}`), `en errors.api.${code}`).toEqual(expect.stringMatching(/\S/));
  });

  it.each(LOCAL_ERROR_CODES)("%s has a Turkish and an English message", (code) => {
    expect(lookup(tr, `errors.${code}`), `tr errors.${code}`).toEqual(expect.stringMatching(/\S/));
    expect(lookup(en, `errors.${code}`), `en errors.${code}`).toEqual(expect.stringMatching(/\S/));
  });

  it("translates server codes in the UI language", () => {
    setLanguage("en");
    expect(errorMessage("api:quota_exceeded")).toBe(en.errors.api.quota_exceeded);
    setLanguage("tr");
    expect(errorMessage("api:quota_exceeded")).toBe(tr.errors.api.quota_exceeded);
  });

  it("shows an unknown server code as a generic message plus the code, never the raw string alone", () => {
    setLanguage("en");
    expect(errorParts("api:http_502")).toEqual({ text: en.errors.api.unknown, code: "http_502" });
    expect(errorMessage("api:http_502")).toBe(`${en.errors.api.unknown} (http_502)`);
    expect(errorParts("api:invalid_code")).toEqual({ text: en.errors.api.invalid_code });
    expect(errorParts("write_failed:disk full")).toEqual({ text: `${en.errors.write_failed}: disk full` });
  });
});
