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
const { num, compactNum, numHtml, relocalizeNumbers, setLocale, starsHtml } = await import(pathToFileURL(bundlePath).href);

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

test("numHtml carries the raw value so the number can be reformatted", () => {
  setLocale("en-US");
  assert.equal(numHtml(49280), '<span data-num="49280">49,280</span>');
  assert.equal(numHtml(49280, true), '<span data-num="49280" data-num-format="compact">49.3K</span>');
  assert.equal(numHtml(undefined), "");
  assert.match(starsHtml(4.3, 1234), /\(<span data-num="1234">1,234<\/span>\)/);
  assert.match(starsHtml(4.3, 49280, true), /\(<span data-num="49280" data-num-format="compact">49\.3K<\/span>\)/);
});

test("relocalizeNumbers rewrites number nodes with the current locale", () => {
  setLocale("en-US");
  const writes = [];
  const node = (dataset, text) => ({
    dataset,
    get textContent() {
      return text;
    },
    set textContent(value) {
      writes.push(value);
      text = value;
    },
  });
  const nodes = [
    node({ num: "49280" }, "49,280"),
    node({ num: "49280", numFormat: "compact" }, "49.3K"),
    node({ num: "812" }, "812"),
    node({ num: "oops" }, "oops"),
    node({ num: "" }, ""),
  ];
  const root = { querySelectorAll: (selector) => (selector === "[data-num]" ? nodes : []) };
  setLocale("de-DE");
  relocalizeNumbers(root);
  assert.deepEqual(nodes.map((n) => n.textContent), ["49.280", "49,3K", "812", "oops", ""]);
  assert.deepEqual(writes, ["49.280", "49,3K"], "text that is already right is not rewritten");
});
