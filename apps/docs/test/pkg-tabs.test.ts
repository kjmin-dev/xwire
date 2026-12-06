import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatInstallCommands,
  installTabsMarkdown,
  replaceNpmInstallBlocks,
} from "../scripts/pkg-tabs.ts";

test("formatInstallCommands produces npm, pnpm, yarn, and bun commands", () => {
  assert.deepEqual(formatInstallCommands("@zwire/core @zwire/react"), {
    npm: "npm install @zwire/core @zwire/react",
    pnpm: "pnpm add @zwire/core @zwire/react",
    yarn: "yarn add @zwire/core @zwire/react",
    bun: "bun add @zwire/core @zwire/react",
  });
});

test("replaceNpmInstallBlocks converts fenced npm install blocks into InstallTabs", () => {
  const input = [
    "## Install",
    "",
    "```bash",
    "npm install @zwire/core @zwire/vue",
    "```",
    "",
    "```ts",
    "import { atom } from '@zwire/core';",
    "```",
  ].join("\n");

  const { body, replaced } = replaceNpmInstallBlocks(input);
  assert.equal(replaced, 1);
  assert.ok(body.includes('<InstallTabs packages="@zwire/core @zwire/vue" />'));
  assert.ok(body.includes("import { atom } from '@zwire/core';"));
});

test("installTabsMarkdown emits clean Markdown with all four package managers", () => {
  assert.equal(
    installTabsMarkdown("@zwire/core"),
    [
      "```sh",
      "npm install @zwire/core",
      "# or: pnpm add @zwire/core | yarn add @zwire/core | bun add @zwire/core",
      "```",
    ].join("\n"),
  );
});
