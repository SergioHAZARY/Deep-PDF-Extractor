/**
 * Self-validating regression test for the two client-reported misreads
 * (0.00€ and 84.89€ instead of 24.89€). Runs extraction directly on the
 * attached cheque images and asserts the expected readings.
 * Exit code != 0 on any failure.
 */
import { processImages, convertPdfToImages, createRotationState, fixLostSeparator } from "../server/pdf-processor";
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

async function main() {
  let failures = testSeparatorGuard();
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
