/**
 * Encoded spellings of /uploads/… ("/uploads%2Fsongs%2F…", "/x/..%2Fuploads/…") do not match the rewrite to the
 * authenticated route, but Next.js decodes them when it looks for files in `public/`. Old installations that still
 * mount their uploads there would serve such files without login – the proxy refuses every path that only DECODES
 * to an upload path. (Plain /uploads/… never reaches the proxy, see its matcher.)
 */
export function isDisguisedUploadPath(pathname: string): boolean {
  let decoded = pathname;
  for (let round = 0; round < 5; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      // Not decodable as a whole: only an attempt if it contains encoded separators or dots.
      return /%(2f|5c|2e|25)/i.test(decoded);
    }
    if (next === decoded) break;
    decoded = next;
  }
  const resolved: string[] = [];
  for (const segment of decoded.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") resolved.pop();
    else resolved.push(segment);
  }
  return /^(uploads|exports)$/i.test(resolved[0] ?? "") && resolved.length > 1;
}
