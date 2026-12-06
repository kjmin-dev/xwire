// Search and generative-engine optimization helpers for the zwire documentation site:
//
// - `robotsTxt`: generates `/robots.txt` pointing to the configured site origin's sitemap index.
// - `cleanSitemap`: strips `noindex` demo iframe pages and untranslated `/ko/` fallback pages from
//   generated `sitemap-*.xml` files along with `xhtml:link` alternates pointing to them.
// - `jsonLdForPage`: builds Schema.org JSON-LD (`WebSite` + `SoftwareApplication`/`SoftwareSourceCode`
//   on the homepage, `TechArticle` + `BreadcrumbList` on inner documentation pages).
// - `applyRouteSeo`: sets canonical, hreflang, fallback `noindex, follow`, and JSON-LD per route.

import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

export const SITE_NAME = "zwire";
export const REPOSITORY = "https://github.com/kjmin-dev/zwire";
export const AUTHOR = { name: "Kyoungjun Min", url: "https://github.com/kjmin-dev" } as const;

export const OG_IMAGE_PATH = "/og-image.png";
export const OG_IMAGE_WIDTH = "1200";
export const OG_IMAGE_HEIGHT = "630";
export const OG_IMAGE_ALT =
  "zwire — Zero-global, zero-dependency transactional reactive state engine for TypeScript and Rust.";

export const HOME_TITLE = {
  en: "zwire — Zero-Global Transactional Reactive State Engine for TypeScript & Rust",
  ko: "zwire — TypeScript와 Rust를 위한 제로 글로벌 트랜잭션 반응형 상태 엔진",
} as const;

const SECTION_META: Record<string, { en: string; ko: string; path?: string }> = {
  architecture: { en: "Architecture", ko: "아키텍처", path: "/architecture/overview/" },
  examples: { en: "Examples", ko: "예제", path: "/examples/rust-ts-sync/" },
  "getting-started": { en: "Getting started", ko: "시작하기" },
  guides: { en: "Guides", ko: "가이드", path: "/guides/scopes-and-ssr/" },
  hosting: { en: "Hosting this site", ko: "사이트 호스팅" },
  project: { en: "Project", ko: "프로젝트", path: "/project/contributing/" },
  protocol: { en: "Wire protocol", ko: "와이어 프로토콜", path: "/protocol/specification/" },
  reference: { en: "API reference", ko: "API 레퍼런스", path: "/reference/ts-core/" },
  rust: { en: "Rust", ko: "Rust", path: "/rust/overview/" },
  typescript: { en: "TypeScript", ko: "TypeScript", path: "/typescript/core/" },
  "why-zwire": { en: "Why zwire", ko: "왜 zwire인가" },
};

/** Normalizes a URL pathname to start and end with `/` (root stays `/`). */
export function normalizePath(pathname: string): string {
  const withLead = pathname.startsWith("/") ? pathname : `/${pathname}`;
  if (withLead === "/") return "/";
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

/** Whether a pathname is a standalone demo iframe page (`noindex`, embedded on doc pages). */
export function isDemoPathname(pathname: string): boolean {
  const normalized = normalizePath(pathname);
  return normalized.startsWith("/demo/");
}

/** Removes a leading locale segment (for example `/ko/getting-started/` -> `/getting-started/`). */
export function stripLocalePrefix(pathname: string, locale: string): string {
  const normalized = normalizePath(pathname);
  const prefix = `/${locale}/`;
  if (normalized === prefix) return "/";
  if (normalized.startsWith(prefix)) return `/${normalized.slice(prefix.length)}`;
  return normalized;
}

/** Converts an Astro content entry id (such as `ko`, `ko/getting-started`) to its normalized URL path. */
export function entryIdToPath(id: string): string {
  const clean = id.replace(/\.(?:md|mdx)$/i, "").replace(/\\/g, "/");
  if (clean === "" || clean === "index") return "/";
  if (clean.endsWith("/index")) return normalizePath(clean.slice(0, -"/index".length));
  return normalizePath(clean);
}

/** Collects normalized URL paths for all actual Korean translations under `<contentRoot>/ko`. */
export async function translatedKoPaths(contentRoot: string): Promise<Set<string>> {
  const koRoot = join(contentRoot, "ko");
  const paths = new Set<string>();
  let entries;
  try {
    entries = await readdir(koRoot, { withFileTypes: true, recursive: true });
  } catch {
    return paths;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:md|mdx)$/i.test(entry.name)) continue;
    const rel = relative(contentRoot, join(entry.parentPath, entry.name));
    paths.add(entryIdToPath(rel));
  }
  return paths;
}

/**
 * Whether a URL pathname must stay out of search engine sitemaps: demo iframe pages (`noindex`)
 * and untranslated `/ko/` fallback pages that duplicate English pages verbatim.
 */
export function shouldExcludeFromSitemap(
  pathname: string,
  translatedKo: ReadonlySet<string>,
): boolean {
  const normalized = normalizePath(pathname);
  if (isDemoPathname(normalized)) return true;
  if (normalized === "/ko/" || normalized.startsWith("/ko/")) {
    return !translatedKo.has(normalized);
  }
  return false;
}

/**
 * Removes excluded `<url>` blocks and dangling `<xhtml:link>` alternates from an XML sitemap.
 * Single-language `<url>` blocks drop redundant `<xhtml:link>` entries once no translated sibling remains.
 */
export function pruneSitemapXml(
  xml: string,
  translatedKo: ReadonlySet<string>,
): { xml: string; removedUrls: number; removedAlternates: number } {
  let removedUrls = 0;
  let removedAlternates = 0;

  const updated = xml.replace(/<url>[\s\S]*?<\/url>/g, (block) => {
    const loc = block.match(/<loc>([^<]+)<\/loc>/)?.[1];
    if (!loc) return block;
    const locPath = new URL(loc).pathname;
    if (shouldExcludeFromSitemap(locPath, translatedKo)) {
      removedUrls++;
      return "";
    }

    let keptAlternates = 0;
    const pruned = block.replace(/<xhtml:link\b[^>]*\bhref="([^"]+)"[^>]*\/>/g, (tag, href) => {
      const altPath = new URL(href).pathname;
      if (shouldExcludeFromSitemap(altPath, translatedKo)) {
        removedAlternates++;
        return "";
      }
      keptAlternates++;
      return tag;
    });

    if (keptAlternates === 1) {
      removedAlternates++;
      return pruned.replace(/<xhtml:link\b[^>]*\/>/g, "");
    }
    return pruned;
  });

  return { xml: updated, removedUrls, removedAlternates };
}

/** Formats `/robots.txt` for the configured `site` origin. */
export function robotsTxt(site: URL): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${new URL("/sitemap-index.xml", site).href}\n`;
}

export type JsonLdInput = {
  pathname: string;
  site: URL;
  title: string;
  description: string;
  lang: string;
  isHome: boolean;
  version?: string;
};

/**
 * Builds Schema.org JSON-LD (`@graph`) for a documentation page:
 * - Homepages emit `WebSite` and `SoftwareApplication` / `SoftwareSourceCode`.
 * - Inner pages emit `TechArticle` and `BreadcrumbList`.
 */
export function jsonLdForPage(input: JsonLdInput): Record<string, unknown> {
  const localeKey = input.lang === "ko" ? "ko" : "en";
  const pagePath = normalizePath(input.pathname);
  const pageUrl = new URL(pagePath, input.site).href;
  const rootUrl = new URL("/", input.site).href;
  const homeUrl = new URL(localeKey === "ko" ? "/ko/" : "/", input.site).href;
  const imageUrl = new URL(OG_IMAGE_PATH, input.site).href;

  if (input.isHome) {
    return {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebSite",
          "@id": `${homeUrl}#website`,
          name: SITE_NAME,
          alternateName: "zwire Reactive State Engine",
          url: homeUrl,
          inLanguage: input.lang,
          description: input.description,
          publisher: { "@type": "Person", ...AUTHOR },
        },
        {
          "@type": ["SoftwareApplication", "SoftwareSourceCode"],
          "@id": `${rootUrl}#software`,
          name: SITE_NAME,
          alternateName: "zwire Transactional Reactive State Engine",
          description: input.description,
          applicationCategory: "DeveloperApplication",
          operatingSystem: "Cross-platform (Node.js, Bun, Browsers, Rust, WebAssembly)",
          url: rootUrl,
          codeRepository: REPOSITORY,
          sameAs: [REPOSITORY],
          license: "https://opensource.org/licenses/MIT",
          image: imageUrl,
          programmingLanguage: ["TypeScript", "JavaScript", "Rust"],
          author: { "@type": "Person", ...AUTHOR },
          ...(input.version ? { softwareVersion: input.version } : {}),
          offers: {
            "@type": "Offer",
            price: "0",
            priceCurrency: "USD",
          },
        },
      ],
    };
  }

  const unprefixed = localeKey === "ko" ? stripLocalePrefix(pagePath, "ko") : pagePath;
  const segments = unprefixed.split("/").filter(Boolean);
  const breadcrumbItems: Record<string, unknown>[] = [
    {
      "@type": "ListItem",
      position: 1,
      name: localeKey === "ko" ? "홈" : "Home",
      item: homeUrl,
    },
  ];

  const first = segments[0];
  if (first && segments.length > 1) {
    const meta = SECTION_META[first];
    if (meta?.path) {
      const sectionPath = localeKey === "ko" ? `/ko${meta.path}` : meta.path;
      if (sectionPath !== pagePath) {
        breadcrumbItems.push({
          "@type": "ListItem",
          position: breadcrumbItems.length + 1,
          name: meta[localeKey],
          item: new URL(sectionPath, input.site).href,
        });
      }
    }
  }

  breadcrumbItems.push({
    "@type": "ListItem",
    position: breadcrumbItems.length + 1,
    name: input.title,
    item: pageUrl,
  });

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "TechArticle",
        "@id": `${pageUrl}#article`,
        headline: input.title,
        description: input.description,
        url: pageUrl,
        inLanguage: input.lang,
        image: imageUrl,
        author: { "@type": "Person", ...AUTHOR },
        publisher: { "@type": "Person", ...AUTHOR },
        isPartOf: { "@id": `${homeUrl}#website` },
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${pageUrl}#breadcrumb`,
        itemListElement: breadcrumbItems,
      },
    ],
  };
}

export type HeadEntry = {
  tag: string;
  attrs?: Record<string, string | boolean | undefined>;
  content?: string;
};

export type RouteSeoInput = {
  pathname: string;
  site: URL | undefined;
  title: string;
  description: string;
  lang: string;
  locale?: string;
  isHome: boolean;
  isFallback: boolean;
  translatedKo: ReadonlySet<string>;
  version?: string;
};

/** Applies canonical, hreflang, fallback `noindex`, and JSON-LD adjustments to Starlight's head list. */
export function applyRouteSeo(head: HeadEntry[], input: RouteSeoInput): void {
  const site = input.site ?? new URL("http://localhost:4321");
  const normalized = normalizePath(input.pathname);

  if (input.isFallback && input.locale === "ko") {
    const enPath = stripLocalePrefix(normalized, "ko");
    const enUrl = new URL(enPath, site).href;

    const removeIndices: number[] = [];
    for (let i = 0; i < head.length; i++) {
      const item = head[i];
      if (!item) continue;
      if (item.tag === "link" && item.attrs?.hreflang) {
        removeIndices.push(i);
      } else if (item.tag === "link" && item.attrs?.rel === "canonical") {
        item.attrs.href = enUrl;
      } else if (item.tag === "meta" && item.attrs?.property === "og:url") {
        item.attrs.content = enUrl;
      } else if (item.tag === "meta" && item.attrs?.property === "og:locale") {
        item.attrs.content = "en";
      }
    }
    for (let i = removeIndices.length - 1; i >= 0; i--) {
      head.splice(removeIndices[i]!, 1);
    }
    head.push({ tag: "meta", attrs: { name: "robots", content: "noindex, follow" } });
    return;
  }

  const enPath = input.locale === "ko" ? stripLocalePrefix(normalized, "ko") : normalized;
  const koPath = enPath === "/" ? "/ko/" : `/ko${enPath}`;
  const hasKoSibling = input.translatedKo.has(koPath);

  if (!hasKoSibling) {
    for (let i = head.length - 1; i >= 0; i--) {
      const item = head[i];
      if (item?.tag === "link" && item.attrs?.hreflang) {
        head.splice(i, 1);
      }
    }
  }

  if (input.isHome) {
    const homeTitle = input.lang === "ko" ? HOME_TITLE.ko : HOME_TITLE.en;
    for (const item of head) {
      if (item.tag === "title") {
        item.content = homeTitle;
      } else if (item.tag === "meta" && item.attrs?.property === "og:title") {
        item.attrs.content = homeTitle;
      } else if (item.tag === "meta" && item.attrs?.property === "og:type") {
        item.attrs.content = "website";
      }
    }
  }

  const ld = jsonLdForPage({
    pathname: normalized,
    site,
    title: input.title,
    description: input.description,
    lang: input.lang,
    isHome: input.isHome,
    version: input.version,
  });
  head.push({
    tag: "script",
    attrs: { type: "application/ld+json" },
    content: JSON.stringify(ld),
  });
}

/** Resolves the `apps/docs` root directory both from source scripts and bundled Astro routes. */
export function docsRoot(): string {
  const cwd = process.cwd();
  if (existsSync(join(cwd, "src/content/docs"))) return cwd;
  return fileURLToPath(new URL("..", import.meta.url));
}

/** Astro integration that prunes `noindex` demo routes and untranslated `/ko/` fallbacks from sitemaps. */
export function cleanSitemap(contentDir: string): AstroIntegration {
  return {
    name: "zwire-clean-sitemap",
    hooks: {
      "astro:build:done": async ({ dir, logger }) => {
        const outDir = fileURLToPath(dir);
        const translatedKo = await translatedKoPaths(contentDir);
        const entries = await readdir(outDir);
        for (const name of entries) {
          if (!/^sitemap-\d+\.xml$/.test(name)) continue;
          const file = join(outDir, name);
          if (!existsSync(file)) continue;
          const raw = await readFile(file, "utf8");
          const { xml, removedUrls, removedAlternates } = pruneSitemapXml(raw, translatedKo);
          await writeFile(file, xml, "utf8");
          logger.info(
            `cleaned ${name}: removed ${removedUrls} excluded URL(s) and ${removedAlternates} alternate(s)`,
          );
        }
      },
    },
  };
}
