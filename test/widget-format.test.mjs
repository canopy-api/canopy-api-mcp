// Unit tests for the widget render helpers (widgets/format.ts).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await build({
  entryPoints: [join(root, "widgets", "format.ts")],
  bundle: true,
  format: "esm",
  write: false,
});
const bundleDir = mkdtempSync(join(tmpdir(), "widget-format-"));
after(() => rmSync(bundleDir, { recursive: true, force: true }));
const bundlePath = join(bundleDir, "format.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const { num, compactNum, setLocale } = await import(pathToFileURL(bundlePath).href);

test("numbers follow the host locale once it is set", () => {
  setLocale("en-US");
  assert.equal(num(49280), "49,280");
  assert.equal(compactNum(9280), "9,280");
  setLocale("de-DE");
  assert.equal(num(49280), "49.280");
  assert.equal(compactNum(9280), "9.280");
  assert.equal(compactNum(49280), "49,3K");
  setLocale("en_US"); // underscore form, as some hosts send
  assert.equal(num(49280), "49,280");
  assert.equal(compactNum(49280), "49.3K");
  assert.equal(compactNum(2_500_000), "2.5M");
});

test("malformed or non-string locales are ignored", () => {
  setLocale("de-DE");
  setLocale("not a locale!");
  setLocale(undefined);
  setLocale(42);
  assert.equal(num(49280), "49.280");
});
