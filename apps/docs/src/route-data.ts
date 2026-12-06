// Per-route adjustments for Starlight pages:
// - Scope the sidebar and Previous/Next pagination to the active documentation track
//   (Core & Guides, TypeScript, Rust, or Protocol & Arch).
// - Advertise the plain-Markdown `.md` copy of every English page for agents and text clients.
// - Apply search, social, hreflang, fallback `noindex`, and JSON-LD rules from `scripts/seo.ts`.

/// <reference types="@astrojs/starlight" />

import { join, resolve } from "node:path";
import { defineRouteMiddleware, type StarlightRouteData } from "@astrojs/starlight/route-data";
import { readWorkspaceVersion } from "../../../scripts/changelog.ts";
import { isEnglishDoc } from "../scripts/plain-markdown.ts";
import { applyRouteSeo, docsRoot, translatedKoPaths } from "../scripts/seo.ts";
import { getTrackMeta, trackForPathname } from "../scripts/tracks.ts";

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
  const route = locals.starlightRoute;
  const { entry, head, isFallback, lang, locale, pagination, sidebar } = route;
  const { translatedKo, version } = await loadSiteMeta();

  // Filter sidebar to the active track's inner groups and scope pagination within that track.
  const activeTrack = trackForPathname(url.pathname);
  const trackMeta = getTrackMeta(activeTrack);
  const matchedGroup = sidebar.find(
    (item) =>
      item.type === "group" &&
      (item.label === trackMeta.label.en || item.label === trackMeta.label.ko),
  );
  if (matchedGroup?.type === "group") {
    route.sidebar = matchedGroup.entries;
  }

  const trackPages = links(route.sidebar).filter((link) => !isExternal(link));
  const current = trackPages.findIndex((link) => link.isCurrent);
  if (current !== -1) {
    pagination.prev = trackPages[current - 1];
    pagination.next = trackPages[current + 1];
  } else {
    if (isExternal(pagination.prev)) pagination.prev = undefined;
    if (isExternal(pagination.next)) pagination.next = undefined;
  }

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
});
