import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "src");
const output = join(root, "dist");
const resources = join(output, "viewer");
const require = createRequire(import.meta.url);
const pdf = dirname(require.resolve("pdfjs-dist/package.json"));
const commit = process.env.SURF_ACE_BUILD_COMMIT ??
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Expected the exact Surf Ace source commit");

await rm(output, { recursive: true, force: true });
await mkdir(resources, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ["src/main.ts"],
  outfile: join(output, "main.cjs"),
  bundle: true, platform: "node", target: "node24", format: "cjs", sourcemap: true,
  external: ["electron"],
  define: { SURF_ACE_COMMIT: JSON.stringify(commit) },
});

const viewer = join(source, "viewer");
for (const name of await readdir(viewer)) {
  if (name.endsWith(".ts")) continue;
  await cp(join(viewer, name), join(resources, name), { recursive: true });
}
await build({
  entryPoints: [join(viewer, "content.ts")],
  outfile: join(resources, "content.js"),
  bundle: true, platform: "browser", format: "esm", target: "chrome138",
});
await mkdir(join(resources, "pdfjs"), { recursive: true });
for (const library of ["pdf.mjs", "pdf.worker.mjs"]) {
  await cp(join(pdf, "build", library), join(resources, "pdfjs", library));
}
for (const [from, to] of [["standard_fonts", "fonts"], ["cmaps", "cmaps"], ["wasm", "wasm"]]) {
  await cp(join(pdf, from), join(resources, to), { recursive: true });
}
for (const file of ["Rajdhani-Regular.ttf", "Rajdhani-Bold.ttf", "OFL-Rajdhani.txt"]) {
  await cp(join(source, "renderer", "fonts", file), join(resources, "fonts", file));
}

const retainedTests = ["markdown-rendering.test.ts", "window-placement.test.ts", "browser-control.test.ts"];
const tests = [];
for (const file of retainedTests) {
  const path = join(root, "test", file);
  if ((await stat(path)).isFile()) tests.push(path);
}
await build({
  entryPoints: tests, outdir: join(output, "test"), bundle: true, platform: "node",
  format: "esm", target: "node24", external: ["electron"],
});
