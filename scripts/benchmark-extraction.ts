/**
 * Extraction quality/speed benchmark.
 * Runs the same reference PDF through several configs and compares
 * montant fields page by page against the baseline (max quality).
 *
 * Usage: tsx scripts/benchmark-extraction.ts [variant...]
 *   variants: baseline baseline2 nothink think512
 */
import { processPdf, getRateLimitRetries, getRateLimitWaitMs, parseEuroNumber, type PageExtractionResult } from "../server/pdf-processor";
import * as fs from "fs";

const PDF = "attached_assets/05112025FR_FID_50CH5_compressed_1768291910080.pdf";
const PAGES = Number(process.env.BENCH_PAGES || "30");
const FIELDS =
  "num_client, nom_client, check_number, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur";
const OUT_DIR = "/tmp/bench-results";

// The user's full production field list (41 fields) and the reduced list (15)
const FIELDS_FULL =
  "num_client, code_avantage, nom_client, address, date, email, order_number, products, total_price, payment_method, shipping_address, page, type, bank_name, bank_services, branch_name, branch_code, branch_phone, account_number, beneficiary_name, beneficiary_address, check_number, amount, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur, company_name, company_address, valid_until, date_anniversaire, portable, contact_phone, contact_hours, suivi_commande_phone, website, montant_articles, frais_envoi, service_rapide_option, return_policy, gift_offer";
const FIELDS_REDUCED =
  "num_client, nom_client, address, order_number, products, total_price, type, bank_name, check_number, amount, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance";
// products replaced by a lightweight page-type signal
const FIELDS_NOPRODUCTS =
  "num_client, nom_client, address, order_number, has_products (true if the page is an order form listing products, else false), total_price, type, bank_name, check_number, amount, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance";

const VARIANTS: Record<string, { thinkingBudget?: number; fields?: string }> = {
  baseline: {}, // model default (dynamic thinking) = max quality reference
  baseline2: {}, // same config again -> measures run-to-run noise
  nothink: { thinkingBudget: 0 },
  think512: { thinkingBudget: 512 },
  newrot: {}, // same config, after sample-first rotation change -> zero-diff proof
  fieldsfull: { fields: FIELDS_FULL },
  fieldsfull2: { fields: FIELDS_FULL },
  fieldsreduced: { fields: FIELDS_REDUCED },
  fieldsreduced2: { fields: FIELDS_REDUCED },
  fieldsnoproducts: { fields: FIELDS_NOPRODUCTS },
  fieldsnoproducts2: { fields: FIELDS_NOPRODUCTS },
};

async function run(name: string) {
  const opts = VARIANTS[name] ?? {};
  const t0 = Date.now();
  const retries0 = getRateLimitRetries();
  const retryWait0 = getRateLimitWaitMs();
  let firstPageSecs: number | null = null;
  const pages = await processPdf(
    PDF,
    opts.fields ?? FIELDS,
    (p) => {
      if (p.status === "extracting" && firstPageSecs === null) {
        firstPageSecs = (Date.now() - t0) / 1000;
      }
    },
    PAGES,
    opts
  );
  const secs = (Date.now() - t0) / 1000;
  const retries = getRateLimitRetries() - retries0;
  const retryWaitSecs = (getRateLimitWaitMs() - retryWait0) / 1000;
  const errors = pages.filter((p) => p.error).length;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    `${OUT_DIR}/${name}.json`,
    JSON.stringify({ secs, firstPageSecs, retries, retryWaitSecs, errors, concurrency: process.env.GEMINI_CONCURRENCY, pages }, null, 2)
  );
  console.log(
    `[${name}] total=${secs.toFixed(1)}s firstPage=${firstPageSecs !== null ? (firstPageSecs as number).toFixed(1) : "?"}s retries=${retries} retryWait=${retryWaitSecs.toFixed(1)}s errors=${errors} pages=${pages.length}`
  );
  lotMagnitudeCheck(name, pages);
}

/**
 * Lot-level sanity check (client spec): the sum of cheque amounts read must
 * stay within one order of magnitude of the sum of order totals. This is the
 * check that catches "10 cheques read at 100x their value" without looking at
 * a single page (50 981 € vs 2 525 € is visible from the totals alone).
 * Only meaningful when the run's fields include total_price.
 */
function lotMagnitudeCheck(name: string, pages: PageExtractionResult[]) {
  let sumCheques = 0, nCheques = 0, sumTotals = 0, nTotals = 0;
  for (const p of pages) {
    const v = p.montant_verifie;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) { sumCheques += v; nCheques++; continue; }
    const t = parseEuroNumber(p.total_price);
    if (t !== null && t > 0) { sumTotals += t; nTotals++; }
  }
  if (nCheques === 0 || nTotals === 0) return;
  const ratio = sumCheques / sumTotals;
  const ok = ratio < 3 && ratio > 1 / 3;
  console.log(
    `[${name}] LOT CHECK ${ok ? "OK" : "*** MAGNITUDE MISMATCH ***"}: cheques=${sumCheques.toFixed(2)}€ (${nCheques}) vs order totals=${sumTotals.toFixed(2)}€ (${nTotals}) ratio=${ratio.toFixed(2)}`
  );
  if (!ok) process.exitCode = 1;
}

function norm(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).toLowerCase().replace(/[\s.,'€-]+/g, " ").trim();
}

function compare(refName: string, testName: string) {
  const ref = JSON.parse(fs.readFileSync(`${OUT_DIR}/${refName}.json`, "utf8"));
  const test = JSON.parse(fs.readFileSync(`${OUT_DIR}/${testName}.json`, "utf8"));
  const fields = ["somme_en_toutes_lettres", "montant_chiffres", "montant_concordance"];
  const stats: Record<string, number> = {};
  for (const f of fields) stats[f] = 0;
  let refNonEmpty = 0, testNonEmpty = 0, trueToFalse = 0;
  let refErrors = 0, testErrors = 0;

  for (const rp of ref.pages as PageExtractionResult[]) {
    const tp = (test.pages as PageExtractionResult[]).find((p) => p.page_number === rp.page_number);
    if (rp.error) refErrors++;
    if (!tp || tp.error) testErrors++;
    if (!tp) continue;
    if (norm(rp.somme_en_toutes_lettres) !== "") refNonEmpty++;
    if (norm(tp.somme_en_toutes_lettres) !== "") testNonEmpty++;
    for (const f of fields) {
      if (norm(rp[f]) !== norm(tp[f])) {
        stats[f]++;
        console.log(`  page ${rp.page_number} ${f}: "${rp[f]}" -> "${tp[f]}"`);
      }
    }
    if (rp.montant_concordance === true && tp.montant_concordance === false) trueToFalse++;
  }

  console.log(`\n=== ${testName} vs ${refName} ===`);
  console.log(`pages: ref=${ref.pages.length} test=${test.pages.length}`);
  console.log(`errors: ref=${refErrors} test=${testErrors}`);
  console.log(`somme non vides: ref=${refNonEmpty} test=${testNonEmpty}`);
  for (const f of fields) console.log(`${f} diffs: ${stats[f]}`);
  console.log(`concordance true->false: ${trueToFalse}`);
  console.log(`durée: ref=${ref.secs.toFixed(1)}s test=${test.secs.toFixed(1)}s`);
}

async function main() {
  const args = process.argv.slice(2);
  for (const a of args) {
    if (a.startsWith("compare:")) {
      const [, refName, testName] = a.split(":");
      compare(refName, testName);
    } else {
      await run(a);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
