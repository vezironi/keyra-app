/**
 * Test helper: keyra-server's sync and attachment semantics in memory, following
 * keyra-server/src/routes/sync.ts and src/sync/apply.ts (seq per accepted change, revisions,
 * tombstones, purged_seq/fullResync/resume paging of 1000, synthetic revision-0 conflicts,
 * 500 changes / 4 MB body / 1 MB ciphertext / 50 MB record quota). Errors are thrown as the
 * server's error codes (strings), like the Tauri commands do.
 *
 * `fakeTransport` wraps it as an engine `Transport` with identity "crypto": the ciphertext is
 * the base64 of `<kind>|<id>|<plain>`, so opening checks kind and id like the real AAD does.
 */
import type { RemoteAttachment } from "../api";
import type { Change, EncBlob, PullResponse, PushResponse, Transport, WireRecord } from "./engine";
import { PREFS_ID, type PlainRecord } from "./records";

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_CHANGES = 500;
export const MAX_CIPHERTEXT_BYTES = 1024 * 1024;
export const PAGE_SIZE = 1000;
export const RECORD_QUOTA = 52428800;

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TYPES = new Set(["item", "folder", "collection", "subscription", "prefs"]);
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Decoded byte length of standard padded base64, or -1 when it is not valid base64. */
export function b64Len(s: string): number {
  if (!B64.test(s)) return -1;
  return (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}

export function toB64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromB64(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

type Stored = WireRecord & { size: number };

export class FakeServer {
  seq = 0;
  purgedSeq = 0;
  recordBytes = 0;
  readonly records = new Map<string, Stored>();
  readonly attachments = new Map<string, RemoteAttachment>();
  /** Every push request body as received (after validation), in order. */
  readonly pushLog: Change[][] = [];
  /** Every pull request, in order. */
  readonly pullLog: { since: number; resume: boolean }[] = [];
  now: () => number = () => Date.now();

  /** GET /v1/sync?since=<since>[&resume=1] */
  pull(since: number, resume = false): PullResponse {
    if (!Number.isSafeInteger(since) || since < 0) throw "invalid_request";
    this.pullLog.push({ since, resume });
    const fullResync = since === 0 || since > this.seq || (since < this.purgedSeq && !resume);
    const rows = [...this.records.values()]
      .filter((r) => (fullResync ? !r.deleted && r.seq <= this.seq : r.seq > since && r.seq <= this.seq))
      .sort((a, b) => a.seq - b.seq)
      .slice(0, PAGE_SIZE + 1);
    const hasMore = rows.length > PAGE_SIZE;
    const page = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
    return { seq: hasMore ? page[page.length - 1].seq : this.seq, fullResync, hasMore, records: page.map(toWire) };
  }

  /** POST /v1/sync with the raw JSON body (the 4 MB cap is checked before parsing). */
  push(body: string): PushResponse {
    if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) throw "payload_too_large";
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      throw "invalid_request";
    }
    const changes = validate(raw);
    this.pushLog.push(changes);

    let seq = this.seq;
    let recordBytes = this.recordBytes;
    const accepted: PushResponse["accepted"] = [];
    const conflicts: WireRecord[] = [];
    const writes: Stored[] = [];
    for (const ch of changes) {
      const cur = this.records.get(ch.id);
      const curRev = cur?.revision ?? 0;
      if ((cur && cur.type !== ch.type) || ch.baseRevision !== curRev) {
        conflicts.push(cur ? toWire(cur) : { id: ch.id, type: ch.type, revision: 0, seq: 0, deleted: true, keyId: null, nonce: "", ciphertext: "" });
        continue;
      }
      seq += 1;
      const revision = curRev + 1;
      const size = ch.deleted ? 0 : b64Len(ch.ciphertext);
      recordBytes += size - (cur?.size ?? 0);
      writes.push({
        id: ch.id,
        type: ch.type,
        revision,
        seq,
        deleted: ch.deleted,
        keyId: null,
        nonce: ch.deleted ? "" : ch.nonce,
        ciphertext: ch.deleted ? "" : ch.ciphertext,
        size,
      });
      accepted.push({ id: ch.id, revision, seq });
    }
    if (recordBytes > RECORD_QUOTA && recordBytes > this.recordBytes) throw "record_quota_exceeded";
    for (const w of writes) this.records.set(w.id, w);
    if (writes.length > 0) {
      this.seq = seq;
      this.recordBytes = recordBytes;
    }
    return { seq, accepted, conflicts };
  }

  /** The retention job: drops every tombstone and raises `purgedSeq` to the highest dropped seq. */
  purgeTombstones(): number {
    let n = 0;
    for (const [id, r] of this.records) {
      if (!r.deleted) continue;
      this.records.delete(id);
      this.purgedSeq = Math.max(this.purgedSeq, r.seq);
      n++;
    }
    return n;
  }

  /** Writes a record as if another client had pushed it (base = current revision). */
  write(rec: PlainRecord | { kind: PlainRecord["kind"]; id: string; deleted: true }): WireRecord {
    const cur = this.records.get(rec.id);
    const deleted = "deleted" in rec;
    const ciphertext = deleted ? "" : toB64(`${rec.kind}|${rec.id}|${rec.plain}`);
    const res = this.push(
      JSON.stringify({
        changes: [{ id: rec.id, type: rec.kind, baseRevision: cur?.revision ?? 0, deleted, keyId: null, nonce: deleted ? "" : NONCE, ciphertext }],
      }),
    );
    if (res.accepted.length !== 1) throw "write_conflict";
    return toWire(this.records.get(rec.id)!);
  }

  /** The decrypted plain JSON of a stored live record (identity crypto), or null. */
  plain(id: string): string | null {
    const r = this.records.get(id);
    if (!r || r.deleted) return null;
    const text = fromB64(r.ciphertext);
    return text.slice(text.indexOf("|", text.indexOf("|") + 1) + 1);
  }

  /** Reserve + upload + complete in one step. */
  uploadAttachment(id: string): void {
    if (!ID_PATTERN.test(id)) throw "invalid_id";
    if (this.attachments.has(id)) throw "attachment_exists";
    this.attachments.set(id, { id, size: 64, status: "complete", createdAt: new Date(this.now()).toISOString() });
  }

  removeAttachment(id: string): void {
    if (!this.attachments.delete(id)) throw "not_found";
  }

  listAttachments(): RemoteAttachment[] {
    return [...this.attachments.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

const NONCE = btoa(String.fromCharCode(...new Uint8Array(24)));

function toWire(r: Stored | WireRecord): WireRecord {
  return {
    id: r.id,
    type: r.type,
    revision: r.revision,
    seq: r.seq,
    deleted: r.deleted,
    keyId: null,
    nonce: r.deleted ? "" : r.nonce,
    ciphertext: r.deleted ? "" : r.ciphertext,
  };
}

/** The route's zod schema plus `validate()` (sync.ts). */
function validate(raw: unknown): Change[] {
  const changes = (raw as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES) throw "invalid_request";
  const seen = new Set<string>();
  for (const ch of changes as Change[]) {
    if (
      !ch ||
      typeof ch.id !== "string" ||
      ch.id.length > 64 ||
      !TYPES.has(ch.type) ||
      !Number.isInteger(ch.baseRevision) ||
      ch.baseRevision < 0 ||
      ch.baseRevision > 2_147_483_646 ||
      typeof ch.deleted !== "boolean" ||
      ch.keyId !== null ||
      typeof ch.nonce !== "string" ||
      typeof ch.ciphertext !== "string"
    ) {
      throw "invalid_request";
    }
  }
  for (const ch of changes as Change[]) {
    if (!ID_PATTERN.test(ch.id)) throw "invalid_id";
    if (seen.has(ch.id)) throw "duplicate_id";
    seen.add(ch.id);
    if ((ch.type === "prefs") !== (ch.id === PREFS_ID)) throw "invalid_prefs_id";
    if (ch.deleted) {
      if (ch.nonce !== "" || ch.ciphertext !== "") throw "invalid_request";
    } else {
      const ct = b64Len(ch.ciphertext);
      if (b64Len(ch.nonce) !== 24 || ct < 16 || ct > MAX_CIPHERTEXT_BYTES) throw "invalid_request";
    }
  }
  return changes as Change[];
}

export interface FakeTransportOptions {
  /** Record ids that fail to open (as `decrypt_failed`). */
  failOpen?: Set<string>;
  /** Attachment ids whose upload throws. */
  failUpload?: Set<string>;
}

/** A Transport over `server` with identity crypto; `calls` counts every method call, `localRemoved` lists local-only removals. */
export function fakeTransport(server: FakeServer, opts: FakeTransportOptions = {}): Transport & { calls: Record<string, number>; localRemoved: string[] } {
  const calls: Record<string, number> = {};
  const localRemoved: string[] = [];
  const count = (k: string) => (calls[k] = (calls[k] ?? 0) + 1);
  return {
    calls,
    localRemoved,
    async pull(since, resume) {
      count("pull");
      return structuredClone(server.pull(since, resume));
    },
    async push(changes) {
      count("push");
      return structuredClone(server.push(JSON.stringify({ changes })));
    },
    async seal(recs): Promise<EncBlob[]> {
      count("seal");
      if (recs.length > 1000) throw "batch_too_large";
      return recs.map((r) => ({ nonce: NONCE, ciphertext: toB64(`${r.kind}|${r.id}|${r.plain}`) }));
    },
    async open(recs) {
      count("open");
      if (recs.length > 1000) throw "batch_too_large";
      return recs.map((r) => {
        if (opts.failOpen?.has(r.id)) return new Error("decrypt_failed");
        const text = fromB64(r.ciphertext);
        const prefix = `${r.type}|${r.id}|`;
        return text.startsWith(prefix) ? text.slice(prefix.length) : new Error("decrypt_failed");
      });
    },
    async uploadAttachment(id) {
      count("uploadAttachment");
      if (opts.failUpload?.has(id)) throw "network";
      // Like the Rust upload: an attachment the server already holds counts as uploaded.
      if (!server.attachments.has(id)) server.uploadAttachment(id);
    },
    async removeAttachment(id) {
      count("removeAttachment");
      server.removeAttachment(id);
    },
    async removeLocalAttachment(id) {
      count("removeLocalAttachment");
      localRemoved.push(id);
    },
    async listAttachments() {
      count("listAttachments");
      return structuredClone(server.listAttachments());
    },
  };
}
