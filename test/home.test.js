// The note a Uses row opens (its "home") and Remove's partner lines, found through the
// main-passage lookup by book (bug 9). Run: node test/home.test.js
const { createReader } = require("../src/reader");
const { PassageIndex } = require("../src/passage-index");

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : (fail++, console.log("FAIL", name, "\n  got ", JSON.stringify(got), "\n  want", JSON.stringify(want)));
};
// The home of the Uses row for `passage` in the note at `path`.
const home = (ix, path, passage) => ix.intertextsFor(path).uses.find((u) => u.passage === passage)?.home ?? null;

// ---- Which note is home ----
const ix = new PassageIndex(createReader(), { broadChapters: 2 });
ix.setFile("Hebrews 1v5.md", ["## Intertexts", "- Isa 56:7 (alludes to)", "- Ps 2:7 (quotes)"].join("\n"), "Hebrews 1v5");
check("no note on the target: no home", [home(ix, "Hebrews 1v5.md", "Isaiah 56:7"), home(ix, "Hebrews 1v5.md", "Psalms 2:7")], [null, null]);

ix.setFile("Isaiah 56.md", "Chapter note.", "Isaiah 56");
ix.setFile("Isaiah 56v1-8 — study.md", "Study.", "Isaiah 56v1-8 — study");
check("covering notes only: the shorter path wins a tie", home(ix, "Hebrews 1v5.md", "Isaiah 56:7"), "Isaiah 56.md");

ix.setFile("Isaiah 56v7.md", "Verse note.", "Isaiah 56v7");
check("a note on exactly the passage wins", home(ix, "Hebrews 1v5.md", "Isaiah 56:7"), "Isaiah 56v7.md");

ix.setFile("Temple prayer.md", "Text.", "Temple prayer", "Psalm 2:7");
check("main passage from the property counts (name not a passage)", home(ix, "Hebrews 1v5.md", "Psalms 2:7"), "Temple prayer.md");

ix.remove("Isaiah 56v7.md");
check("deleted note: no longer home", home(ix, "Hebrews 1v5.md", "Isaiah 56:7"), "Isaiah 56.md");

ix.rename("Isaiah 56.md", "Old/Isaiah 56 — chapter notes from 2019.md", "Chapter note.", "Isaiah 56 — chapter notes from 2019");
check("renamed note: found at its new path", home(ix, "Hebrews 1v5.md", "Isaiah 56:7"), "Isaiah 56v1-8 — study.md");

ix.setFile("Isaiah 56v1-8 — study.md", "Now about Jeremiah.", "x", "Jer 7:11");
check("main passage changed to another book: dropped from the old book", home(ix, "Hebrews 1v5.md", "Isaiah 56:7"), "Old/Isaiah 56 — chapter notes from 2019.md");
check("…and listed under the new one", [...ix.mainNotes(24)].map((e) => e.path), ["Isaiah 56v1-8 — study.md"]);

// ---- Same answers as the old way (every note checked), in a generated vault ----
const lo = (r) => r.c1 * 1000 + (r.v1 ?? 0), hi = (r) => r.c2 * 1000 + (r.v2 ?? 999);
const sameRange = (a, b) => a.book === b.book && lo(a) === lo(b) && hi(a) === hi(b);
const overlaps = (a, b) => a.book === b.book && lo(a) <= hi(b) && lo(b) <= hi(a);
const name = (p) => p.split("/").pop().replace(/\.md$/, "");
function oldHome(big, path, ref) {
  let best = null;
  for (const oe of big.files.values()) {
    if (oe.path === path) continue;
    const m = oe.main.find((x) => sameRange(x, ref)) || oe.main.find((x) => overlaps(x, ref) && lo(x) <= lo(ref) && hi(x) >= hi(ref));
    if (!m) continue;
    const score = (sameRange(m, ref) ? 0 : 2) + (big.reader.parseName(name(oe.path))[0]?.start === 0 ? 0 : 1);
    if (!best || score < best.score || (score === best.score && oe.path.length < best.path.length)) best = { path: oe.path, score };
  }
  return best && best.path;
}
function oldPartners(big, row) {
  const pe = big.files.get(row.path);
  if (!pe || !pe.main.length) return [];
  const out = [];
  for (const oe of big.files.values()) {
    if (oe.path === row.path || !oe.main.some((m) => overlaps(m, row.target))) continue;
    for (const it of oe.intertexts) if (!!it.reverse !== !!row.reverse && pe.main.some((m) => overlaps(m, it.target))) out.push({ path: oe.path, line: it.line, lineText: it.lineText });
  }
  return out;
}

// A small seeded random generator, so a failure can be repeated.
let seed = 9;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
const BOOKS = ["Gen", "Exod", "Ps", "Isa", "Dan", "Matt", "Mark", "John", "Heb", "Rev"];
const passage = () => {
  const b = BOOKS[rnd(BOOKS.length)], c = 1 + rnd(5), v = 1 + rnd(12);
  return [`${b} ${c}`, `${b} ${c}:${v}`, `${b} ${c}:${v}-${v + 1 + rnd(4)}`][rnd(3)];
};
const fileName = (p) => p.replace(/:/, "v");
const big = new PassageIndex(createReader(), { broadChapters: 2 });
const paths = [];
for (let i = 0; i < 5000; i++) {
  const main = passage();
  const lines = ["## Intertexts"];
  for (let k = rnd(4); k > 0; k--) lines.push(`- ${passage()} (${["alludes to", "quotes", "quoted by", "echoed by"][rnd(4)]})`);
  // Most notes are named by their passage; some use the property; a few share a passage.
  const kind = rnd(10);
  const path = kind < 7 ? `P${i % 7}/${fileName(main)}${i >= 700 ? ` ${i}` : ""}.md` : `Notes/Note ${i}.md`;
  if (big.files.has(path)) continue;
  big.setFile(path, lines.join("\n"), name(path), kind < 7 ? undefined : main);
  paths.push(path);
}
// Churn: delete some, rename some, change some notes' main passage.
for (let i = 0; i < 600; i++) {
  const p = paths[rnd(paths.length)];
  if (!big.files.has(p)) continue;
  const op = rnd(3);
  if (op === 0) big.remove(p);
  else if (op === 1) { const np = `Moved/${i} ${name(p)}.md`; big.rename(p, np, "## Intertexts\n- Isa 2:3 (quotes)", name(np)); paths.push(np); }
  else big.setFile(p, "## Intertexts\n- Dan 3:4 (quotes)", name(p), passage());
}

let rows = 0, homeDiff = 0, partnerDiff = 0;
for (const [path, e] of big.files) {
  if (!e.intertexts.length) continue;
  for (const u of big.intertextsFor(path).uses.filter((x) => x.path === path)) {
    rows++;
    if (u.home !== oldHome(big, path, u.target)) { if (homeDiff++ < 3) console.log("home differs:", path, u.passage, u.home, oldHome(big, path, u.target)); }
  }
  if (rows < 3000) for (const it of e.intertexts) {
    const row = { ...it, path };
    if (JSON.stringify(big.partnerLines(row)) !== JSON.stringify(oldPartners(big, row))) partnerDiff++;
  }
}
check(`homes match the old way (${rows} Uses rows, ${big.files.size} notes)`, homeDiff, 0);
check("partner lines match the old way", partnerDiff, 0);
check("lookup holds only indexed notes", [...big.mainByBook.values()].every((s) => [...s].every((p) => big.files.has(p))), true);
check("every note with a main passage is in the lookup",
  [...big.files.values()].every((e) => e.main.every((m) => big.mainByBook.get(m.book)?.has(e.path))), true);

console.log(fail ? `${fail} failed, ${pass} passed` : `All ${pass} passed`);
process.exit(fail ? 1 : 0);
