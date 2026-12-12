/** Parsed OpenSSH public key line: "<type> <base64 blob> [comment]". */
export interface SshPublicKey {
  keyType: string;
  blob: Uint8Array;
  comment: string;
}

export function parsePublicKey(line: string): SshPublicKey | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || !/^(ssh-|ecdsa-|sk-)/.test(parts[0])) return null;
  try {
    const bin = atob(parts[1]);
    const blob = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    // The blob starts with the key type as a length-prefixed string; it must match.
    const len = (blob[0] << 24) | (blob[1] << 16) | (blob[2] << 8) | blob[3];
    if (new TextDecoder().decode(blob.slice(4, 4 + len)) !== parts[0]) return null;
    return { keyType: parts[0], blob, comment: parts.slice(2).join(" ") };
  } catch {
    return null;
  }
}

/** OpenSSH-style fingerprint: "SHA256:" + unpadded base64 of the blob's SHA-256. */
export async function fingerprint(key: SshPublicKey): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key.blob as BufferSource));
  return `SHA256:${btoa(String.fromCharCode(...hash)).replace(/=+$/, "")}`;
}
