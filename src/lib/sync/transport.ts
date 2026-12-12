import { api } from "../api";
import type { PullResponse, PushResponse, Transport } from "./engine";

/** The production Transport: `/v1/sync` through the authenticated passthrough, crypto and attachments in Rust. */
export function createTransport(): Transport {
  return {
    pull: (since, resume) => api.account.request<PullResponse>("GET", `/v1/sync?since=${since}${resume ? "&resume=1" : ""}`),
    push: (changes) => api.account.request<PushResponse>("POST", "/v1/sync", { changes }),
    seal: (recs) => api.account.sealRecords(recs.map((r) => ({ kind: r.kind, id: r.id, plain: r.plain }))),
    open: async (recs) => {
      const out = await api.account.openRecords(recs.map((r) => ({ kind: r.type, id: r.id, nonce: r.nonce, ciphertext: r.ciphertext })));
      return out.map((o) => ("plain" in o ? o.plain : new Error(o.error)));
    },
    uploadAttachment: (id) => api.account.attachmentUpload(id),
    // Also deletes the local copy: callers only remove attachments no item references.
    removeAttachment: (id) => api.account.attachmentRemove(id, true),
    removeLocalAttachment: (id) => api.account.attachmentRemove(id, false),
    listAttachments: () => api.account.attachmentList(),
  };
}
