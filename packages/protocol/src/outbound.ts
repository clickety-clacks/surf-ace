import type { Capabilities } from "./outbound-types.js";
export type * from "./outbound-types.js";
export { ANNOTATION_MAX_IMAGE_BYTES, ANNOTATION_MAX_RECORD_BYTES } from "./annotation.js";
export { BROWSER_KEYS, type BrowserKeySpec } from "./browser-keys.js";
export { canonicalJson, type CanonicalJson } from "./canonical-json.js";

export const BROWSER_CONTROL_FEATURE_FLAG = "SURF_ACE_FEATURE_BROWSER_CONTROL";

export const BROWSER_CONTROL_ACTIONS = [
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.fill",
  "browser.press",
  "browser.scroll",
  "browser.select",
  "browser.back",
  "browser.forward",
  "browser.reload",
] as const satisfies readonly Capabilities["actions"][number][];

function defaultEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

export function isBrowserControlEnabled(env: Record<string, string | undefined> = defaultEnv()): boolean {
  const raw = env[BROWSER_CONTROL_FEATURE_FLAG];
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

/** A complete binary WebSocket message carries one transfer part. */
export type TransferPart = {
  transferId: string;
  offset: bigint;
  payload: Uint8Array;
};

export const TRANSFER_HEADER_BYTES = 24;
export const TRANSFER_CHUNK_BYTES = 64 * 1024;
const UUID_BYTES = 16;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_OFFSET = 0xffff_ffff_ffff_ffffn;

export function encodeTransferPart(part: TransferPart): Uint8Array {
  if (!UUID.test(part.transferId)) throw new TypeError("Expected a canonical transfer UUID");
  if (part.offset < 0n || part.offset > MAX_OFFSET) throw new RangeError("Invalid transfer offset");
  if (!part.payload.length) throw new RangeError("A transfer part must contain bytes");

  const bytes = new Uint8Array(TRANSFER_HEADER_BYTES + part.payload.length);
  const hex = part.transferId.replace(/-/g, "");
  for (let index = 0; index < UUID_BYTES; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  new DataView(bytes.buffer).setBigUint64(UUID_BYTES, part.offset, false);
  bytes.set(part.payload, TRANSFER_HEADER_BYTES);
  return bytes;
}

export function decodeTransferPart(bytes: Uint8Array): TransferPart {
  if (bytes.length <= TRANSFER_HEADER_BYTES) throw new RangeError("Incomplete transfer part");

  const hex = Array.from(bytes.subarray(0, UUID_BYTES), (value) => value.toString(16).padStart(2, "0")).join("");
  const transferId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    transferId,
    offset: data.getBigUint64(UUID_BYTES, false),
    payload: bytes.subarray(TRANSFER_HEADER_BYTES),
  };
}

/** Same identity for journal backfill, original-source retries and local migration. */
export function legacyNoteId(installationId: string, sourceEpoch: string, sourceEventId: string): string {
  return `legacy:${JSON.stringify([installationId, sourceEpoch, sourceEventId])}`;
}
