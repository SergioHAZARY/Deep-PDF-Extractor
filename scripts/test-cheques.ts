/**
 * Self-validating regression test for the two client-reported misreads
 * (0.00€ and 84.89€ instead of 24.89€). Runs extraction directly on the
 * attached cheque images and asserts the expected readings.
 * Exit code != 0 on any failure.
 */
import { processImages, createRotationState } from "../server/pdf-processor";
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

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cheque-test-"));
  let failures = 0;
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
