/**
 * Proof that client-side pdf-lib splitting does NOT alter scanned page images.
 * Splits the reference PDF into 20-page batches with pdf-lib (same code path
 * as the browser), renders both original and split pages with pdftoppm at the
 * exact production settings, and compares SHA-256 of every page image.
 */
import { PDFDocument } from "pdf-lib";
import { execSync } from "child_process";
import * as fs from "fs";

const PDF = "attached_assets/05112025FR_FID_50CH5_compressed_1768291910080.pdf";
const PAGES = 30;
const BATCH = 20;
const DIR = "/tmp/split-check";

async function main() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(`${DIR}/orig`, { recursive: true });

  const src = await PDFDocument.load(fs.readFileSync(PDF));
  const batchFiles: { file: string; startPage: number }[] = [];
  for (let start = 0; start < PAGES; start += BATCH) {
    const end = Math.min(start + BATCH, PAGES);
    const doc = await PDFDocument.create();
    const pages = await doc.copyPages(src, Array.from({ length: end - start }, (_, i) => start + i));
    pages.forEach((p) => doc.addPage(p));
    const file = `${DIR}/batch-${start + 1}.pdf`;
    fs.writeFileSync(file, await doc.save());
    batchFiles.push({ file, startPage: start + 1 });
  }

  // Render originals (exact production pdftoppm settings)
  execSync(`pdftoppm -jpeg -jpegopt quality=85 -r 72 -l ${PAGES} "${PDF}" "${DIR}/orig/page"`);

  let identical = 0, different = 0;
  for (const { file, startPage } of batchFiles) {
    const outDir = `${DIR}/split-${startPage}`;
    fs.mkdirSync(outDir, { recursive: true });
    execSync(`pdftoppm -jpeg -jpegopt quality=85 -r 72 "${file}" "${outDir}/page"`);
    const splitImgs = fs.readdirSync(outDir).sort();
    splitImgs.forEach((img, i) => {
      const globalPage = startPage + i;
      const origImg = fs.readdirSync(`${DIR}/orig`).sort()[globalPage - 1];
      const h1 = execSync(`sha256sum "${DIR}/orig/${origImg}"`).toString().split(" ")[0];
      const h2 = execSync(`sha256sum "${outDir}/${img}"`).toString().split(" ")[0];
      if (h1 === h2) identical++;
      else { different++; console.log(`DIFF page ${globalPage}: ${origImg} vs ${img}`); }
    });
  }
  console.log(`\nPages rendues identiques (SHA-256): ${identical}/${identical + different}`);
  const sizes = batchFiles.map((b) => (fs.statSync(b.file).size / 1024 / 1024).toFixed(1));
  console.log(`Tailles des lots (Mo): ${sizes.join(", ")} | original: ${(fs.statSync(PDF).size / 1024 / 1024).toFixed(1)}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
