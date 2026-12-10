// Obsidian's "Excluded files" (Settings → Files and links), as Obsidian itself reads them
// (MetadataCache.updateUserIgnoreFilters, checked in Obsidian 1.8, 2026-12-10):
//   - an entry like "/.../" (longer than 2 characters) is a regular expression, matched anywhere;
//   - any other entry is a path prefix: "prayers/" skips prayers/x.md, and "prayers" also skips
//     prayers-old/x.md, the same as in Obsidian;
//   - case is ignored; blank entries and bad expressions are skipped.
//
// ignoreMatcher(filters) → (path) => the entry that matches it (as written), or undefined.
export function ignoreMatcher(filters) {
  const tests = [];
  for (const raw of Array.isArray(filters) ? filters : []) {
    if (typeof raw !== "string") continue;
    const f = raw.trim();
    if (!f) continue;
    try {
      const re = f.length > 2 && f.startsWith("/") && f.endsWith("/")
        ? new RegExp(f.slice(1, -1), "i")
        : new RegExp("^" + f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      tests.push([raw, re]);
    } catch (e) {
      // Obsidian logs and skips a bad expression too.
    }
  }
  return (path) => tests.find(([, re]) => re.test(path))?.[0];
}
