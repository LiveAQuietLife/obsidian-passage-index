// node test/fold.test.js
const { foldGroup, foldText } = require("../src/fold");

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) pass++; else { fail++; console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const A = { path: "Rev 2v8-11", about: true }, B = { path: "Rev 1v19-20" }, C = { path: "Rev 3v12-13" }, D = { path: "Index" };
const names = (r) => ({ shown: r.shown.map((n) => n.path), dim: r.shownDimmed.map((n) => n.path), folded: r.folded });

eq("Rev 2:9 in 3v17-19: about note only", names(foldGroup([A, B, C], [])), { shown: ["Rev 2v8-11"], dim: [], folded: 2 });
eq("dimmed rows fold too", names(foldGroup([A, B], [D])), { shown: ["Rev 2v8-11"], dim: [], folded: 2 });
eq("only dimmed besides about", names(foldGroup([A], [D])), { shown: ["Rev 2v8-11"], dim: [], folded: 1 });
eq("main passage never folds", names(foldGroup([A, B], [], { isMain: true })), { shown: ["Rev 2v8-11", "Rev 1v19-20"], dim: [], folded: 0 });
eq("no about note: everything shows", names(foldGroup([B, C], [D])), { shown: ["Rev 1v19-20", "Rev 3v12-13"], dim: ["Index"], folded: 0 });
eq("only about notes: nothing to fold", names(foldGroup([A], [])), { shown: ["Rev 2v8-11"], dim: [], folded: 0 });
eq("setting off", names(foldGroup([A, B], [], { on: false })), { shown: ["Rev 2v8-11", "Rev 1v19-20"], dim: [], folded: 0 });
eq("opened with show", names(foldGroup([A, B], [D], { open: true })), { shown: ["Rev 2v8-11", "Rev 1v19-20"], dim: ["Index"], folded: 0 });
eq("empty group", names(foldGroup([], [])), { shown: [], dim: [], folded: 0 });
eq("text: 1", foldText(1), "1 more note cites it — show");
eq("text: 2", foldText(2), "2 more notes cite it — show");
eq("text: with dimmed", foldText(6, 4), "2 more notes cite it (4 dimmed) — show");
eq("text: only dimmed", foldText(4, 4), "4 dimmed — show");
eq("text: 1 and 1 dimmed", foldText(2, 1), "1 more note cites it (1 dimmed) — show");
eq("foldedDimmed counted", foldGroup([A, B, C], [D]).foldedDimmed, 1);

console.log(`fold: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
