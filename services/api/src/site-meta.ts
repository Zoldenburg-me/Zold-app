/**
 * What the website says about itself, shared by the API (routes/pages.ts,
 * http/policy.ts) and the static zoldhq.com build (scripts/build-landing.ts).
 * No imports, so the build can load it without the server's config.
 */

/** RFC 9116 allows at most a year ahead. */
export const SECURITY_TXT_EXPIRES = "2027-10-26T00:00:00.000Z";

export function securityTxt(canonical?: string): string {
  return [
    "Contact: mailto:security@zoldhq.com",
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    ...(canonical ? [`Canonical: ${canonical}`] : []),
    "Policy: https://github.com/Zoldenburg-me/Zold-app/blob/main/SECURITY.md",
    "Preferred-Languages: en, de",
  ].join("\n") + "\n";
}

/**
 * The page's own site policy; why each directive is there: http/policy.ts.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Share-preview tags. They need absolute urls; with no base, og:image is
 *  relative and canonical is left out. */
export function absTags(base: string, canonicalPath?: string): string {
  const tags = [
    `<meta property="og:image" content="${attr(`${base}/og-image.png`)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:image" content="${attr(`${base}/og-image.png`)}" />`,
  ];
  if (base && canonicalPath) {
    tags.push(`<link rel="canonical" href="${attr(base + canonicalPath)}" />`);
    tags.push(`<meta property="og:url" content="${attr(base + canonicalPath)}" />`);
  }
  return tags.join("\n");
}

/** A sitemap of absolute urls. */
export function sitemapXml(base: string, paths: string[]): string {
  const urls = paths.map((p) => `  <url><loc>${attr(base + p)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}
