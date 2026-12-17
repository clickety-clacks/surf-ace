import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BROWSER_CONTROL_ACTIONS,
  BROWSER_CONTROL_FEATURE_FLAG,
  BROWSER_KEYS,
  decodeTransferPart,
  encodeTransferPart,
  isBrowserControlEnabled,
  type TransferPart,
} from "./outbound.js";

type JsonSchema = {
  $schema?: string;
  title?: string;
  $defs?: Record<string, JsonSchema>;
  $ref?: string;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  if?: JsonSchema;
  then?: JsonSchema;
  const?: unknown;
  enum?: unknown[];
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minLength?: number;
  minItems?: number;
  minimum?: number;
  pattern?: string;
  description?: string;
  uniqueItems?: boolean;
};

const SUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "title",
  "description",
  "$defs",
  "$ref",
  "oneOf",
  "anyOf",
  "allOf",
  "if",
  "then",
  "const",
  "enum",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minLength",
  "minItems",
  "minimum",
  "pattern",
  "uniqueItems",
]);

function validateAgainstSchema(
  root: JsonSchema,
  node: JsonSchema,
  value: unknown,
  path: string,
): string[] {
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) {
      return [`${path}: unsupported schema keyword "${key}"`];
    }
  }
  if (node.$ref) {
    const defName = node.$ref.replace(/^#\/\$defs\//, "");
    const target = root.$defs?.[defName];
    if (!target) return [`${path}: unresolved $ref ${node.$ref}`];
    return validateAgainstSchema(root, target, value, path);
  }
  const errors: string[] = [];
  if ("const" in node && value !== node.const) {
    errors.push(`${path}: expected const ${JSON.stringify(node.const)}, got ${JSON.stringify(value)}`);
  }
  if (node.enum && !node.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum`);
  }
  if (node.type) {
    const ok =
      (node.type === "null" && value === null) ||
      (node.type === "boolean" && typeof value === "boolean") ||
      (node.type === "string" && typeof value === "string") ||
      (node.type === "number" && typeof value === "number" && Number.isFinite(value)) ||
      (node.type === "integer" && typeof value === "number" && Number.isInteger(value)) ||
      (node.type === "array" && Array.isArray(value)) ||
      (node.type === "object" && typeof value === "object" && value !== null && !Array.isArray(value));
    if (!ok) {
      errors.push(`${path}: expected type ${node.type}, got ${value === null ? "null" : typeof value}`);
      return errors;
    }
  }
  if (typeof value === "string") {
    if (node.minLength !== undefined && value.length < node.minLength) {
      errors.push(`${path}: string shorter than minLength ${node.minLength}`);
    }
    if (node.pattern !== undefined && !new RegExp(node.pattern).test(value)) {
      errors.push(`${path}: string "${value}" failed pattern ${node.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (node.minimum !== undefined && value < node.minimum) {
      errors.push(`${path}: number ${value} < minimum ${node.minimum}`);
    }
  }
  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) {
      errors.push(`${path}: array shorter than minItems ${node.minItems}`);
    }
    if (node.uniqueItems) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) {
        errors.push(`${path}: array items are not unique`);
      }
    }
    if (node.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstSchema(root, node.items, value[i], `${path}[${i}]`));
      }
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (node.required) {
      for (const req of node.required) {
        if (!(req in record)) errors.push(`${path}: missing required property "${req}"`);
      }
    }
    if (node.properties) {
      for (const [k, propSchema] of Object.entries(node.properties)) {
        if (k in record) {
          errors.push(...validateAgainstSchema(root, propSchema, record[k], `${path}.${k}`));
        }
      }
    }
    if (node.additionalProperties !== undefined) {
      for (const k of Object.keys(record)) {
        if (node.properties && k in node.properties) continue;
        if (node.additionalProperties === false) {
          errors.push(`${path}: unexpected additional property "${k}"`);
        } else if (typeof node.additionalProperties === "object") {
          errors.push(...validateAgainstSchema(root, node.additionalProperties, record[k], `${path}.${k}`));
        }
      }
    }
  }
  if (node.oneOf) {
    const matches = node.oneOf.filter((option) => validateAgainstSchema(root, option, value, path).length === 0);
    if (matches.length !== 1) {
      errors.push(`${path}: expected exactly 1 oneOf match, got ${matches.length}`);
    }
  }
  if (node.anyOf) {
    const matched = node.anyOf.some((option) => validateAgainstSchema(root, option, value, path).length === 0);
    if (!matched) errors.push(`${path}: matched none of anyOf`);
  }
  if (node.allOf) {
    for (const sub of node.allOf) {
      errors.push(...validateAgainstSchema(root, sub, value, path));
    }
  }
  if (node.if && node.then) {
    if (validateAgainstSchema(root, node.if, value, path).length === 0) {
      errors.push(...validateAgainstSchema(root, node.then, value, path));
    }
  }
  return errors;
}

test("all outbound-v1.json wire vectors validate against outbound.schema.json", () => {
  const schema: JsonSchema = JSON.parse(readFileSync(new URL("../outbound.schema.json", import.meta.url), "utf8"));
  const exchanges: unknown[][] = JSON.parse(
    readFileSync(new URL("../vectors/outbound-v1.json", import.meta.url), "utf8"),
  );
  let checked = 0;
  for (let i = 0; i < exchanges.length; i++) {
    for (let j = 0; j < exchanges[i].length; j++) {
      const errors = validateAgainstSchema(schema, schema, exchanges[i][j], `vectors[${i}][${j}]`);
      assert.deepEqual(errors, [], `Schema validation failed for vectors[${i}][${j}]: ${errors.join("; ")}`);
      checked++;
    }
  }
  assert.ok(checked > 0);
});

test("browser-keys.json matches BROWSER_KEYS and covers printable ASCII and common named keys", () => {
  const raw = JSON.parse(readFileSync(new URL("../browser-keys.json", import.meta.url), "utf8"));
  assert.deepEqual(BROWSER_KEYS, raw);
  for (let cp = 0x20; cp <= 0x7e; cp++) {
    const ch = String.fromCharCode(cp);
    const spec = BROWSER_KEYS[ch];
    assert.ok(spec, `Missing ASCII key 0x${cp.toString(16)}`);
    assert.equal(spec.text, ch);
  }
  for (const named of [
    "Enter", "Tab", "Escape", "Backspace", "Delete", "Space",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Home", "End", "PageUp", "PageDown", "Insert",
    "F1", "F12", "Shift", "Control", "Alt", "Meta",
  ]) {
    assert.ok(BROWSER_KEYS[named], `Missing named key ${named}`);
  }
  assert.equal(BROWSER_KEYS.Space.key, " ");
  assert.equal(BROWSER_KEYS.Enter.text, "\r");
});

test("browser control feature flag defaults OFF and accepts 1 or true case-insensitively", () => {
  assert.equal(BROWSER_CONTROL_FEATURE_FLAG, "SURF_ACE_FEATURE_BROWSER_CONTROL");
  assert.equal(BROWSER_CONTROL_ACTIONS.length, 10);
  assert.equal(isBrowserControlEnabled({}), false);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: "" }), false);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: "0" }), false);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: "false" }), false);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: "yes" }), false);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: "1" }), true);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: " 1 " }), true);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: "true" }), true);
  assert.equal(isBrowserControlEnabled({ [BROWSER_CONTROL_FEATURE_FLAG]: " TRUE " }), true);
});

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
