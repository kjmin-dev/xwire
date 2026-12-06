// Publishes a plain-Markdown copy of every English page for agents and text clients:
// `/guides/optimistic-tx/` is also served at `/guides/optimistic-tx.md`.

import type { APIRoute, GetStaticPaths } from "astro";
import { getCollection } from "astro:content";
import { isEnglishDoc, plainMarkdown } from "../../scripts/plain-markdown.ts";

export const getStaticPaths: GetStaticPaths = async () => {
  const pages = await getCollection("docs", (entry) => isEnglishDoc(entry.id));
  return pages.map((entry) => ({
    params: { slug: entry.id === "index" ? "index" : entry.id },
    props: { entry },
  }));
};

export const GET: APIRoute = ({ props }) => {
  const { data: frontmatter, body } = props.entry;
  const text = plainMarkdown(body ?? "");
  const description = frontmatter.description ? `> ${frontmatter.description}\n\n` : "";
  return new Response(`# ${frontmatter.title}\n\n${description}${text}\n`, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
};
