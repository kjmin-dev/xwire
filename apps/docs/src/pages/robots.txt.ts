// Generates `/robots.txt` using the configured site origin so forks and preview builds get the
// matching sitemap URL.

import type { APIRoute } from "astro";
import { robotsTxt } from "../../scripts/seo.ts";

export const GET: APIRoute = ({ site }) =>
  new Response(robotsTxt(site ?? new URL("http://localhost:4321")), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
