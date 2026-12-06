// Preloads module dependencies inside each `/demo/<name>/index.html` and inlines the resulting
// page as `srcdoc` on every `<iframe data-demo="...">` in the built documentation site.

import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

export function demoFrames(): AstroIntegration {
  return {
    name: "zwire-demo-frames",
    hooks: {
      "astro:build:done": async ({ dir, logger }) => {
        const root = fileURLToPath(dir);
        const demoDir = join(root, "demo");
        if (!existsSync(demoDir)) return;

        const examples = new Map<string, string>();
        for (const name of await readdir(demoDir)) {
          const file = join(demoDir, name, "index.html");
          if (!existsSync(file)) continue;
          const html = await preloadModules(await readFile(file, "utf8"), root);
          await writeFile(file, html);
          examples.set(name, html);
        }

        let frames = 0;
        const files = (await readdir(root, { recursive: true })).filter(
          (p) => p.endsWith(".html") && !p.startsWith("demo/"),
        );
        for (const rel of files) {
          const file = join(root, rel);
          const html = await readFile(file, "utf8");
          if (!html.includes("data-demo=")) continue;
          const framed = html.replace(/<iframe data-demo="([^"]+)"/g, (tag, name: string) => {
            const example = examples.get(name);
            if (!example) {
              throw new Error(`${rel} embeds the demo "${name}", which has no built /demo/${name}/ page`);
            }
            frames++;
            return `${tag} srcdoc="${example.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;
          });
          if (framed.split("data-demo=").length !== framed.split("srcdoc=").length) {
            throw new Error(`${rel} has a demo frame that demo-frames.ts did not recognize`);
          }
          await writeFile(file, framed);
        }
        logger.info(`inlined ${examples.size} demo(s) into ${frames} frame(s)`);
      },
    },
  };
}

async function preloadModules(html: string, root: string): Promise<string> {
  const scripts = new Set(captures(html, /<script type="module" src="([^"]+)"/g));
  const modules = new Set<string>();
  const visit = async (url: string) => {
    if (modules.has(url)) return;
    modules.add(url);
    const abs = join(root, url);
    if (!existsSync(abs)) return;
    const code = await readFile(abs, "utf8");
    for (const rel of captures(code, /(?:from|import)\s*"(\.{1,2}\/[^"]+\.js)"/g)) {
      await visit(new URL(rel, `file://${url}`).pathname);
    }
  };
  for (const url of captures(html, / (?:component|renderer|before-hydration)-url="([^"]+)"/g)) {
    await visit(url);
  }
  for (const url of scripts) await visit(url);
  const links = [...modules]
    .filter((url) => !scripts.has(url))
    .map((url) => `<link rel="modulepreload" href="${url}">`)
    .join("");
  return html.replace("</head>", `${links}</head>`);
}

const captures = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].flatMap((match) => (match[1] ? [match[1]] : []));
