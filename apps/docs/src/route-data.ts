// Per-route adjustments for Starlight pages:
// - Advertise the plain-Markdown `.md` copy of every English page for agents and text clients.
// - Apply search, social, hreflang, fallback `noindex`, and JSON-LD rules from `scripts/seo.ts`.
// - Keep Previous/Next pagination inside the docs site by skipping external sidebar links.

/// <reference types="@astrojs/starlight" />

import { join, resolve } from "node:path";
import { defineRouteMiddleware, type StarlightRouteData } from "@astrojs/starlight/route-data";
import { readWorkspaceVersion } from "../../../scripts/changelog.ts";
import { isEnglishDoc } from "../scripts/plain-markdown.ts";
import { applyRouteSeo, docsRoot, translatedKoPaths } from "../scripts/seo.ts";

type Entry = StarlightRouteData["sidebar"][number];
type Link = Extract<Entry, { type: "link" }>;

const links = (entries: Entry[]): Link[] =>
  entries.flatMap((entry) => (entry.type === "group" ? links(entry.entries) : [entry]));

const isExternal = (link: Link | undefined) =>
  link !== undefined && /^https?:\/\//.test(link.href);

let siteMetaPromise: Promise<{ translatedKo: Set<string>; version: string }> | undefined;
function loadSiteMeta() {
  if (!siteMetaPromise) {
    const docs = docsRoot();
    siteMetaPromise = Promise.all([
      translatedKoPaths(join(docs, "src/content/docs")),
      readWorkspaceVersion(resolve(docs, "../..")),
    ]).then(([translatedKo, version]) => ({ translatedKo, version }));
  }
  return siteMetaPromise;
}

export const onRequest = defineRouteMiddleware(async ({ locals, site, url }) => {
  const { entry, head, isFallback, lang, locale, pagination, sidebar } = locals.starlightRoute;
  const { translatedKo, version } = await loadSiteMeta();

  // Advertise the plain-Markdown copy of every English page for agents and text clients.
  if (locale === undefined && entry && isEnglishDoc(entry.id)) {
    const slug = entry.id === "" || entry.id === "index" ? "index" : entry.id;
    const mdPath = `/${slug}.md`;
    head.push({
      tag: "link",
      attrs: {
        rel: "alternate",
        type: "text/markdown",
        href: site ? new URL(mdPath, site).href : mdPath,
      },
    });
  }

  if (entry) {
    const isHome =
      entry.id === "" || entry.id === "index" || entry.id === "ko" || entry.id === "ko/index";
    const description =
      entry.data.description ??
      head.find((item) => item.tag === "meta" && item.attrs?.name === "description")?.attrs
        ?.content;
    applyRouteSeo(head, {
      pathname: url.pathname,
      site,
      title: entry.data.title,
      description: typeof description === "string" ? description : "",
      lang,
      locale,
      isHome,
      isFallback: Boolean(isFallback),
      translatedKo,
      version,
    });
  }

  if (!isExternal(pagination.prev) && !isExternal(pagination.next)) return;
  const pages = links(sidebar).filter((link) => !isExternal(link));
  const current = pages.findIndex((link) => link.isCurrent);
  if (current === -1) return;
  if (isExternal(pagination.prev)) pagination.prev = pages[current - 1];
  if (isExternal(pagination.next)) pagination.next = pages[current + 1];
});
