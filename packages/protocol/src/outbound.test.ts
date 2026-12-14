import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodeTransferPart, encodeTransferPart, type TransferPart } from "./outbound.js";

test("complete binary messages deliver two interleaved byte streams around independent control", () => {
  const raw = readFileSync(new URL("../vectors/outbound-binary-v1.json", import.meta.url), "utf8");
  const { frames, files } = JSON.parse(raw);
  const transfers = new Map<string, { received: Buffer; credit: bigint }>();
  let sawControlWhileStreaming = false;
  for (const frame of frames) {
    if (frame.text) {
      const message = frame.text;
      if (message.type === "transfer.ready") {
        assert.equal(message.nextOffset, "0");
        transfers.set(message.transferId, { received: Buffer.alloc(0), credit: BigInt(message.bytes) });
      } else if (message.type === "transfer.complete") {
        const transfer = transfers.get(message.transferId)!;
        assert.equal(transfer.received.length.toString(), message.byteLength);
        const file = files.find((item: { transferId: string }) => item.transferId === message.transferId);
        assert.equal(transfer.received.toString("hex"), file.bytes);
        assert.equal(createHash("sha256").update(transfer.received).digest("hex"), file.sha256);
        transfers.delete(message.transferId);
      } else if (message.type === "list") {
        sawControlWhileStreaming = transfers.size === 2;
      }
      continue;
    }
    const frameBytes = Buffer.from(frame.binary, "hex");
    const part: TransferPart = decodeTransferPart(frameBytes);
    assert.equal(Buffer.from(encodeTransferPart(part)).toString("hex"), frame.binary);
    const transfer = transfers.get(part.transferId)!;
    assert.equal(part.offset, BigInt(transfer.received.length));
    transfer.received = Buffer.concat([transfer.received, part.payload]);
    assert.ok(BigInt(transfer.received.length) <= transfer.credit);
  }
  assert.ok(sawControlWhileStreaming);
  assert.equal(transfers.size, 0);
});
