import { readFileSync, writeFileSync } from "node:fs";

const schema = JSON.parse(readFileSync(new URL("../outbound.schema.json", import.meta.url), "utf8"));
const destination = new URL("../src/outbound-types.ts", import.meta.url);

function typeOf(node, indent = "") {
  if ("$ref" in node) return node.$ref.slice("#/$defs/".length);
  if ("const" in node) return JSON.stringify(node.const);
  if ("enum" in node) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
  if ("oneOf" in node) return node.oneOf.map((option) => typeOf(option, indent)).join(" | ");
  switch (node.type) {
    case "array":
      return `Array<${typeOf(node.items, indent)}>`;
    case "object": {
      if (!node.properties) {
        const value = node.additionalProperties ? typeOf(node.additionalProperties, indent) : "unknown";
        return `Record<string, ${value}>`;
      }
      if (Object.keys(node.properties).length === 0) return "Record<string, never>";
      const fields = Object.entries(node.properties).map(([key, value]) => {
        const optional = node.required.includes(key) ? "" : "?";
        return `${indent}  ${key}${optional}: ${typeOf(value, indent + "  ")};`;
      });
      return `{\n${fields.join("\n")}\n${indent}}`;
    }
    case "integer":
    case "number":
      return "number";
    case "boolean":
    case "string":
    case "null":
      return node.type;
    default:
      throw new Error(`Unsupported schema node: ${JSON.stringify(node)}`);
  }
}

const generated = [
  "// Generated from outbound.schema.json by scripts/generate-outbound-types.mjs.",
  ...Object.entries(schema.$defs).map(([name, node]) => `export type ${name} = ${typeOf(node)};`),
  `export type OutboundMessage = ${typeOf(schema)};`,
].join("\n\n") + "\n";
if (process.argv.includes("--check")) {
  if (generated !== readFileSync(destination, "utf8")) {
    throw new Error("Regenerate the outbound types from outbound.schema.json");
  }
} else {
  writeFileSync(destination, generated);
}
