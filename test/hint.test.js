// Run: node test/hint.test.js
// "Doesn't include this book": which book code, who has it, what to suggest.
const { createReader } = require("../src/reader");
const { bookCode, hasBook, suggestTranslation, passageText } = require("../src/bible");

const reader = createReader();
const ref = (s) => reader.parse(s)[0];
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { ok ? pass++ : (fail++, console.log("FAIL", name, extra)); };

check("code: Pss. Sol.", bookCode(ref("Pss. Sol. 17:43")) === "PSS");
check("code: Matt", bookCode(ref("Matt 5:3")) === "MAT");
check("code: Tobit", bookCode(ref("Tobit 1:1")) === "TOB");
check("code: 1 Enoch is null", bookCode(ref("1 Enoch 1:9")) === null);
check("code: 4 Ezra is null", bookCode(ref("4 Ezra 13:3")) === null);

check("hasBook: plain", hasBook(["GEN", "PSS"], "PSS"));
check("hasBook: missing", !hasBook(["GEN", "TOB"], "PSS"));
check("hasBook: Greek Esther counts", hasBook(["ESG"], "EST"));
check("hasBook: Greek Daniel counts", hasBook(["DAG"], "DAN"));
check("hasBook: null code", !hasBook(["GEN"], null));

check("suggest: Psalms of Solomon → ASVBT", suggestTranslation("PSS") === "eng_abt");
check("suggest: Sirach → ASVBT", suggestTranslation("SIR") === "eng_abt");
check("suggest: 2 Esdras → ASVBT", suggestTranslation("2ES") === "eng_abt");
check("suggest: Matthew → BSB", suggestTranslation("MAT") === "BSB");
check("suggest: none for null", suggestTranslation(null) === null);

const brenton = { id: "eng_bre", short: "Brenton", books: { GEN: [["In the beginning"]], ESG: [["x"]] } };
const t1 = passageText(brenton, ref("Pss. Sol. 17:43"));
check("passageText: missing book flagged", !t1.ok && t1.missingBook && t1.code === "PSS" && /Brenton doesn't include/.test(t1.note), JSON.stringify(t1));
const t2 = passageText(brenton, ref("1 Enoch 1:9"));
check("passageText: no translation has 1 Enoch", !t2.ok && t2.missingBook && t2.code === null && /None of the translations/.test(t2.note), JSON.stringify(t2));
const t3 = passageText(brenton, ref("Gen 1:1"));
check("passageText: present book unaffected", t3.ok && !t3.missingBook);
const t4 = passageText(brenton, ref("Gen 9:1"));
check("passageText: missing chapter isn't a missing book", !t4.ok && !t4.missingBook, JSON.stringify(t4));

console.log(`hint: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
