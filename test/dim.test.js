// node test/dim.test.js
const { parseDimEntry, dimEntry, dimList, isMuteOn } = require("../src/dim");

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) pass++; else { fail++; console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};

eq("alias", parseDimEntry("[[Revelation - Index|Revelation 1:1]]"), { link: "Revelation - Index", label: "Revelation 1:1" });
eq("no alias", parseDimEntry("[[Revelation]]"), { link: "Revelation", label: "" });
eq("path link", parseDimEntry("[[passages/Rev/Revelation 1v1-3|Revelation 1:1–3]]"), { link: "passages/Rev/Revelation 1v1-3", label: "Revelation 1:1–3" });
eq("heading dropped", parseDimEntry("[[Note#Sec|Rev 2:1]]"), { link: "Note", label: "Rev 2:1" });
eq("spaces", parseDimEntry("  [[Note|Rev 2:1]] "), { link: "Note", label: "Rev 2:1" });
eq("text around", parseDimEntry("Rev 1:1 → [[Note]]"), null);
eq("plain text", parseDimEntry("Note"), null);
eq("null", parseDimEntry(null), null);
eq("entry", dimEntry("Revelation - Index", "Revelation 1:1"), "[[Revelation - Index|Revelation 1:1]]");
eq("entry all", dimEntry("Revelation", ""), "[[Revelation]]");
eq("round trip", parseDimEntry(dimEntry("A/B", "Revelation 3:11–13")), { link: "A/B", label: "Revelation 3:11–13" });
eq("list one", dimList("[[A]]"), ["[[A]]"]);
eq("list many", dimList(["[[A]]", null, "[[B|x]]"]), ["[[A]]", "[[B|x]]"]);
eq("list none", dimList(undefined), []);
eq("mute true", isMuteOn(true), true);
eq("mute str", isMuteOn("yes"), true);
eq("mute false", isMuteOn(false), false);
eq("mute empty", isMuteOn(null), false);

console.log(`dim: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
