import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const distDir = path.resolve(import.meta.dirname, "../dist");

test("apps/preview/dist contains hub, headers, wasm-orderbook, and adapter-orders outputs", () => {
  for (const rel of [
    "index.html",
    "404.html",
    "_headers",
    "wasm-orderbook/index.html",
    "wasm-orderbook/engine.js",
    "wasm-orderbook/engine_bg.wasm",
    "wasm-orderbook/view.js",
    "adapter-orders/vue/index.html",
    "adapter-orders/vue/view.js",
    "adapter-orders/solid/index.html",
    "adapter-orders/solid/view.js",
    "adapter-orders/svelte/index.html",
    "adapter-orders/svelte/view.js",
  ]) {
    assert.ok(existsSync(path.join(distDir, rel)), `Missing preview output: ${rel}`);
  }
});

test("preview hub links to all four compiled examples", () => {
  const hub = readFileSync(path.join(distDir, "index.html"), "utf8");
  for (const href of [
    "/wasm-orderbook/",
    "/adapter-orders/vue/",
    "/adapter-orders/solid/",
    "/adapter-orders/svelte/",
  ]) {
    assert.ok(hub.includes(`href="${href}"`), `Preview hub missing link to ${href}`);
  }
});
