/**
 * Self-validating regression test for the two client-reported misreads
 * (0.00€ and 84.89€ instead of 24.89€). Runs extraction directly on the
 * attached cheque images and asserts the expected readings.
 * Exit code != 0 on any failure.
 */
import { processImages, convertPdfToImages, createRotationState, fixLostSeparator, applyPairGuard, parseEuroNumber, computePageAnomalies } from "../server/pdf-processor";
import { PDFDocument } from "pdf-lib";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const CASES = [
  { file: "attached_assets/image_1786430058526.png", label: "LCL (box 24,89E — was read 0.00)" },
  { file: "attached_assets/image_1786430094043.png", label: "Crédit Agricole (box 24E89 — was read 84.89)" },
];
const EXPECTED = 24.89;
const FIELDS =
  "somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur";

/**
 * Pure unit tests for the lost-decimal-separator guard (client case: cheque
 * 64,87 € rendered 6487; both witnesses agree on the euro part → restore).
 */
function testSeparatorGuard(): number {
  const B = (chiffres: unknown, v: unknown, w: unknown) => ({
    montant_chiffres: chiffres, montant_verifie: v, montant_lettres_valeur: w,
  });
  const cases: Array<{ label: string; in: any; expect: unknown }> = [
    // The real client case: literal "6487" (no separator), words "Soixante quatre euros" = 64
    { label: '"6487" 6487 vs 64 -> 64.87', in: B("6487", 6487, 64), expect: 64.87 },
    // Words with cents, euro parts match too
    { label: '"6487" 6487 vs 64.87 -> 64.87', in: B("6487", 6487, 64.87), expect: 64.87 },
    // A visible separator in the literal box = nothing was lost, NEVER touched
    { label: '"6 487,00" 6487 vs 64 untouched (separator visible)', in: B("6 487,00", 6487, 64), expect: 6487 },
    { label: '"568 98" 56898 vs 568 untouched (space separator)', in: B("568 98", 56898, 568), expect: 56898 },
    // The client's mirror case: plain disagreement must NOT be touched
    { label: "29.88 vs 20.88 untouched", in: B("29,88", 29.88, 20.88), expect: 29.88 },
    // Integer disagreement without factor-100 coherence: untouched
    { label: '"2988" 2988 vs 20.88 untouched', in: B("2988", 2988, 20.88), expect: 2988 },
    // Legit large amount, both witnesses agree: untouched
    { label: '"6487" 6487 vs 6487 untouched', in: B("6487", 6487, 6487), expect: 6487 },
    // Words unreadable: report as-is, never guess
    { label: '"6487" 6487 vs null untouched', in: B("6487", 6487, null), expect: 6487 },
    // No literal transcription: be conservative, untouched
    { label: "chiffres null untouched", in: B(null, 6487, 64), expect: 6487 },
    // Boundaries: v=100/w=1 fires only when literal is separator-less
    { label: '"100" 100 vs 1 -> 1', in: B("100", 100, 1), expect: 1 },
    { label: '"1€00" 100 vs 1 untouched', in: B("1€00", 100, 1), expect: 100 },
    // Degenerate values: untouched
    { label: "negative untouched", in: B("-6487", -6487, -64), expect: -6487 },
    { label: "NaN untouched", in: B("6487", NaN, 64), expect: NaN },
    { label: "w=0 untouched", in: B("6487", 6487, 0), expect: 6487 },
    // Normal reading: untouched
    { label: "24.89 vs 24.89 untouched", in: B("24,89E", 24.89, 24.89), expect: 24.89 },
  ];
  let failures = 0;
  for (const c of cases) {
    const out = fixLostSeparator({ page_number: 1, ...c.in });
    const got = out.montant_verifie;
    const ok = Number.isNaN(c.expect as number) ? Number.isNaN(got as number) : got === c.expect;
    const preserved = out.montant_chiffres === c.in.montant_chiffres;
    if (!ok || !preserved) failures++;
    console.log(`${ok && preserved ? "PASS" : "FAIL"} [separator-guard] ${c.label}: got ${JSON.stringify(got)}`);
  }
  return failures;
}

/**
 * Permanent case (client lot 20072026FR ATLAS III FID 50CH7, MULLER):
 * cheque p19 + order form p20, amount 64,87 € — the comma was once lost
 * (rendered 6487 on BOTH pages). The cheque box must give 64.87 and the
 * order total must keep its separator.
 */
async function testMullerPages(runs: number): Promise<number> {
  const SRC = "attached_assets/0_20072026FR_ATLAS_III_FID_50CH7_BDC_1786442364601.pdf";
  const FIELDS =
    "somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur, total_price";
  const fs2 = fs, path2 = path;
  const tmp = fs2.mkdtempSync(path2.join(os.tmpdir(), "muller-test-"));
  let failures = 0;
  try {
    const src = await PDFDocument.load(new Uint8Array(fs2.readFileSync(SRC)), { ignoreEncryption: true });
    const doc = await PDFDocument.create();
    const pages = await doc.copyPages(src, [18, 19]);
    for (const p of pages) doc.addPage(p);
    const pdfPath = path2.join(tmp, "p19-20.pdf");
    fs2.writeFileSync(pdfPath, await doc.save());
    for (let r = 1; r <= runs; r++) {
      const images = await convertPdfToImages(pdfPath);
      const res = await processImages(images, 1, FIELDS, createRotationState());
      for (const p of res) {
        let ok: boolean;
        let label: string;
        if (p.page_number === 1) {
          label = "MULLER cheque p19 (64,87)";
          // The box must give 64.87 with its separator transcribed literally.
          ok =
            p.montant_verifie === 64.87 &&
            typeof p.montant_chiffres === "string" &&
            /64\s*[,.€E]+\s*87/i.test(p.montant_chiffres);
        } else {
          label = "MULLER order p20 (total 64,87)";
          const t = p.total_price;
          ok = typeof t === "string" && /64\s*[,.]\s*87/.test(t);
        }
        if (!ok) failures++;
        console.log(
          `${ok ? "PASS" : "FAIL"} run${r} [${label}]: chiffres=${JSON.stringify(p.montant_chiffres)} verifie=${JSON.stringify(p.montant_verifie)} total_price=${JSON.stringify(p.total_price)} lettres_val=${JSON.stringify(p.montant_lettres_valeur)} conc=${JSON.stringify(p.montant_concordance)}`
        );
      }
    }
  } finally {
    fs2.rmSync(tmp, { recursive: true, force: true });
  }
  return failures;
}

/**
 * Pure unit tests for the NUMERIC-witness pair guard: a cheque box exactly
 * 100x the adjacent order total lost its separator, no lock on the literal
 * transcription (the witness is a number). Ratio must be exact to the cent.
 */
function testPairGuard(): number {
  const cheque = (n: number, v: unknown, chiffres: unknown = null) =>
    ({ page_number: n, montant_verifie: v, montant_chiffres: chiffres });
  const order = (n: number, total: unknown) =>
    ({ page_number: n, montant_verifie: null, total_price: total });
  const cases: Array<{ label: string; pages: any[]; page: number; expect: unknown }> = [
    // The client's 10-cheque pattern: box "5487,00" (separator VISIBLE) = 100x order total
    { label: '"5487,00" 5487 vs order 54.87 -> 54.87', pages: [cheque(1, 5487, "5487,00"), order(2, "54,87")], page: 1, expect: 54.87 },
    // Order page before the cheque also works
    { label: "order before cheque -> fixed", pages: [order(1, "54,87"), cheque(2, 5487, "5487")], page: 2, expect: 54.87 },
    // Ratio NOT exact to the cent: untouched (repair, not arbitration)
    { label: "5488 vs 54.87 untouched (not exactly 100x)", pages: [cheque(1, 5488, "5488"), order(2, "54,87")], page: 1, expect: 5488 },
    { label: "5487.5 vs 54.87 untouched", pages: [cheque(1, 5487.5, "5487,50"), order(2, "54,87")], page: 1, expect: 5487.5 },
    // Witness must be an order page: a neighbouring CHEQUE with a total is ignored
    { label: "cheque neighbour ignored", pages: [cheque(1, 5487, "5487"), { page_number: 2, montant_verifie: 54.87, total_price: "54,87" }], page: 1, expect: 5487 },
    // Non-adjacent order page: untouched
    { label: "non-adjacent order untouched", pages: [cheque(1, 5487, "5487"), order(3, "54,87")], page: 1, expect: 5487 },
    // Normal agreeing pair: untouched
    { label: "64.87 vs order 64.87 untouched", pages: [cheque(1, 64.87, "64,87€"), order(2, "64,87")], page: 1, expect: 64.87 },
    // Unparseable/missing total: untouched
    { label: "garbage total untouched", pages: [cheque(1, 5487, "5487"), order(2, "n/a")], page: 1, expect: 5487 },
  ];
  let failures = 0;
  for (const c of cases) {
    const out = applyPairGuard(c.pages as any);
    const got = out.find((p) => p.page_number === c.page)!.montant_verifie;
    const chiffresPreserved = out.every((p, i) => p.montant_chiffres === (c.pages[i] as any).montant_chiffres);
    const ok = got === c.expect && chiffresPreserved;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [pair-guard] ${c.label}: got ${JSON.stringify(got)}`);
  }
  return failures;
}

/** The client's exact trap: a transcribed space/€ must be a DECIMAL separator, never thousands. */
function testParseEuro(): number {
  const cases: Array<[unknown, number | null]> = [
    ["144 83", 144.83], ["64€90", 64.9], ["38 88€", 38.88], ["54 87", 54.87],
    ["64,87", 64.87], ["126.72", 126.72], ["€ 73,86-", 73.86], ["€144€83", 144.83],
    ["24E89", 24.89], ["6487", 6487], ["64", 64], [64.87, 64.87],
    ["6 487,00", null], ["n/a", null], [null, null], ["", null],
  ];
  let failures = 0;
  for (const [input, expected] of cases) {
    const got = parseEuroNumber(input);
    const ok = got === expected;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [parse-euro] ${JSON.stringify(input)} -> ${JSON.stringify(got)} (expected ${JSON.stringify(expected)})`);
  }
  return failures;
}

/** Structural completeness: the pages 55/56 case — an unread pair must be flagged, never silent. */
function testAnomalies(): number {
  const cheque = (n: number) => ({ page_number: n, montant_verifie: 54.87, montant_chiffres: "54,87" });
  const order = (n: number) => ({ page_number: n, montant_verifie: null, total_price: "54,87", num_client: "X1" });
  const empty = (n: number) => ({ page_number: n, montant_verifie: null, montant_chiffres: null, total_price: null, num_client: null });
  const err = (n: number) => ({ page_number: n, error: "API error" });
  const cases: Array<{ label: string; pages: any[]; expect: number[] }> = [
    { label: "lot complet sans anomalie", pages: [cheque(1), order(2), cheque(3), order(4)], expect: [] },
    // The client's case: cheque page unreadable -> empty page flagged AND its order flagged unpaired
    { label: "chèque illisible p55 -> p55+p56 signalées", pages: [cheque(53), order(54), empty(55), order(56)], expect: [55, 56] },
    { label: "page en erreur signalée", pages: [cheque(1), order(2), err(3), order(4)], expect: [3, 4] },
    { label: "chèque sans bon adjacent signalé", pages: [cheque(1), order(2), cheque(4)], expect: [4] },
    { label: "lot sans chèques (pas de pairage exigé)", pages: [order(1), order(2)], expect: [] },
  ];
  let failures = 0;
  for (const c of cases) {
    const got = computePageAnomalies(c.pages as any).map((a) => a.page_number).sort((x, y) => x - y);
    const ok = JSON.stringify(got) === JSON.stringify(c.expect);
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} [anomalies] ${c.label}: pages signalées ${JSON.stringify(got)} (attendu ${JSON.stringify(c.expect)})`);
  }
  return failures;
}

async function main() {
  let failures = testSeparatorGuard();
  failures += testAnomalies();
  failures += testPairGuard();
  failures += testParseEuro();
  failures += await testMullerPages(Number(process.env.RUNS || "3"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cheque-test-"));
  try {
    const runs = Number(process.env.RUNS || "3");
    for (let r = 1; r <= runs; r++) {
      // fresh copies each run (rotation mutates files)
      const copies = CASES.map((c, i) => {
        const dest = path.join(tmp, `run${r}-page-${i + 1}.png`);
        fs.copyFileSync(c.file, dest);
        return dest;
      });
      const results = await processImages(copies, 1, FIELDS, createRotationState());
      for (const p of results) {
        const label = CASES[p.page_number - 1].label;
        // Per the client's spec: report both witnesses, never arbitrate.
        // - words value must be read correctly (24.89) on both cheques
        // - montant_verifie is the BOX reading, never 0/null here
        // - if the box is misread (verifie != 24.89), the disagreement MUST
        //   be reported: concordance === false
        // montant_chiffres must be the literal box transcription: digits 24
        // and 89 separated by €/E/comma (e.g. "24E89", "24€ 89", "24,89E").
        const literalBox =
          typeof p.montant_chiffres === "string" &&
          /24\s*[€E,.]+\s*89/i.test(p.montant_chiffres);
        // The box reads 24.89; the only tolerated alternative is the known
        // 2→8 digit confusion (84.89), which MUST then be reported as a
        // disagreement (concordance false), never silently arbitrated.
        const okVerifie =
          (p.montant_verifie === EXPECTED && p.montant_concordance === true) ||
          (p.montant_verifie === 84.89 && p.montant_concordance === false);
        const ok =
          p.montant_lettres_valeur === EXPECTED &&
          okVerifie &&
          typeof p.somme_en_toutes_lettres === "string" &&
          /vingt\s*quatre\s*euros?\s*quatre\s*vingt\s*neuf/i.test(p.somme_en_toutes_lettres) &&
          literalBox;
        if (!ok) failures++;
        console.log(
          `${ok ? "PASS" : "FAIL"} run${r} [${label}]: verifie=${JSON.stringify(p.montant_verifie)} lettres_valeur=${JSON.stringify(p.montant_lettres_valeur)} concordance=${JSON.stringify(p.montant_concordance)} chiffres=${JSON.stringify(p.montant_chiffres)} lettres=${JSON.stringify(p.somme_en_toutes_lettres)}`
        );
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`${failures} assertion(s) failed`);
    process.exit(1);
  }
  console.log("All cheque regression checks passed.");
}
main().catch((e) => { console.error(e); process.exit(1); });
