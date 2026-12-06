// Where the live example preview site (apps/preview) is hosted, for the sidebar and example pages.
//
// Unset, PREVIEW_SITE defaults to the local preview server (`mise run preview:dev`), as an unset
// DOCS_SITE defaults to localhost:4321. The Docs workflow always passes the repository variable,
// so in a fork without PREVIEW_SITE set it is an empty string and preview links are omitted:
// a deployed site must never link to localhost.
const site = (process.env.PREVIEW_SITE ?? "http://localhost:4173").replace(/\/+$/, "");

/** Returns the live preview URL (optionally at a sub-path), or `undefined` when disabled. */
export function previewLink(subpath?: string): string | undefined {
  if (!site) return undefined;
  if (!subpath) return `${site}/`;
  const clean = subpath.startsWith("/") ? subpath : `/${subpath}`;
  return `${site}${clean}`;
}
