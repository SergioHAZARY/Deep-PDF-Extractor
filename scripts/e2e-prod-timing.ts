/**
 * One end-to-end timing measurement against the PUBLISHED app,
 * reproducing exactly what the browser does:
 *   split into 20-page batches (pdf-lib) -> /api/extract/start
 *   -> sequential batch uploads -> /finish -> poll /api/jobs/:id every 2s.
 *
 * Usage: BASE_URL=https://deep-pdf-extractor.replit.app npx tsx scripts/e2e-prod-timing.ts
 */
import fs from "fs";
import { PDFDocument } from "pdf-lib";

const BASE = process.env.BASE_URL ?? "https://deep-pdf-extractor.replit.app";
const PDF = process.env.PDF ?? "attached_assets/05112025FR_FID_50CH5_compressed_1768291910080.pdf";
const BATCH = 20;
const FIELDS =
  "num_client, code_avantage, nom_client, address, date, email, order_number, products, total_price, payment_method, shipping_address, page, type, bank_name, bank_services, branch_name, branch_code, branch_phone, account_number, beneficiary_name, beneficiary_address, check_number, amount, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur, company_name, company_address, valid_until, date_anniversaire, portable, contact_phone, contact_hours, suivi_commande_phone, website, montant_articles, frais_envoi, service_rapide_option, return_policy, gift_offer";

function secs(ms: number) {
  return (ms / 1000).toFixed(1) + "s";
}

async function main() {
  const t0 = Date.now();
  const raw = fs.readFileSync(PDF);
  const src = await PDFDocument.load(new Uint8Array(raw), { ignoreEncryption: true });
  const total = src.getPageCount();
  const batches: Uint8Array[] = [];
  for (let start = 0; start < total; start += BATCH) {
    const end = Math.min(start + BATCH, total);
    const doc = await PDFDocument.create();
    const pages = await doc.copyPages(src, Array.from({ length: end - start }, (_, i) => start + i));
    for (const p of pages) doc.addPage(p);
    batches.push(await doc.save());
  }
  const tSplit = Date.now();
  console.log(`split: ${total} pages -> ${batches.length} batches in ${secs(tSplit - t0)}`);

  const startRes = await fetch(`${BASE}/api/extract/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields: FIELDS, filename: "e2e-timing.pdf", totalPages: total }),
  });
  if (!startRes.ok) throw new Error(`start: ${startRes.status} ${await startRes.text()}`);
  const { jobId } = await startRes.json();
  console.log(`jobId=${jobId}`);

  // Poll in parallel so we catch the true first-page instant even during uploads
  let firstPageAt: number | null = null;
  let done: any = null;
  const poller = (async () => {
    while (!done) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const res = await fetch(`${BASE}/api/jobs/${jobId}`);
        if (!res.ok) continue;
        const job = await res.json();
        const cur = job.progress?.currentPage ?? 0;
        if (cur >= 1 && firstPageAt === null) {
          firstPageAt = Date.now();
          console.log(`FIRST PAGE extracted at ${secs(firstPageAt - t0)} (status: ${job.progress?.message})`);
        }
        if (job.status === "complete" || job.status === "failed") {
          done = job;
        }
      } catch {}
    }
  })();

  for (let i = 0; i < batches.length; i++) {
    const fd = new FormData();
    fd.append("pdf", new Blob([Buffer.from(batches[i])], { type: "application/pdf" }), `batch-${i + 1}.pdf`);
    fd.append("startPage", String(i * BATCH + 1));
    const bt = Date.now();
    const res = await fetch(`${BASE}/api/extract/${jobId}/batch`, { method: "POST", body: fd });
    if (!res.ok) throw new Error(`batch ${i + 1}: ${res.status} ${await res.text()}`);
    console.log(`batch ${i + 1}/${batches.length} uploaded (${(batches[i].length / 1e6).toFixed(1)} Mo) in ${secs(Date.now() - bt)} — elapsed ${secs(Date.now() - t0)}`);
  }
  const finRes = await fetch(`${BASE}/api/extract/${jobId}/finish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ totalBatches: batches.length }),
  });
  if (!finRes.ok) throw new Error(`finish: ${finRes.status} ${await finRes.text()}`);
  console.log(`all batches sent + finish at ${secs(Date.now() - t0)}`);

  await poller;
  const tEnd = Date.now();
  if (done.status === "failed") {
    console.log(`JOB FAILED after ${secs(tEnd - t0)}: ${done.error}`);
    process.exit(1);
  }
  console.log(`COMPLETE: ${done.result?.totalPages} pages`);
  console.log(`--- TOTAL end-to-end: ${secs(tEnd - t0)} | first page: ${firstPageAt ? secs(firstPageAt - t0) : "n/a"} ---`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
