import { GoogleGenAI } from "@google/genai";
import { exec } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const execAsync = promisify(exec);

// Simple concurrency limiter (replaces p-limit for better bundling compatibility)
function createLimiter(concurrency: number) {
  let active = 0;
  const queue: (() => void)[] = [];

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    return new Promise((resolve, reject) => {
      const run = async () => {
        active++;
        try {
          const result = await fn();
          resolve(result);
        } catch (error) {
          reject(error);
        } finally {
          active--;
          if (queue.length > 0) {
            const next = queue.shift();
            next?.();
          }
        }
      };

      if (active < concurrency) {
        run();
      } else {
        queue.push(run);
      }
    });
  };
}

// Dynamic concurrency limiter: the limit can be raised/lowered while running.
function createDynamicLimiter(initial: number) {
  let limit = initial;
  let active = 0;
  const queue: (() => void)[] = [];
  const drain = () => {
    while (active < limit && queue.length > 0) queue.shift()!();
  };
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const exec = async () => {
        active++;
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        } finally {
          active--;
          drain();
        }
      };
      if (active < limit) exec();
      else queue.push(exec);
    });
  return {
    run,
    getLimit: () => limit,
    setLimit: (n: number) => {
      limit = n;
      drain();
    },
  };
}

// Concurrency for parallel Gemini API calls.
// The quota is per-minute (requests+tokens), so NO fixed value is right at
// every batch size: 16 is optimal on 30 pages (0 retries) but on 100 pages
// even 4 concurrent calls trigger rate limiting (measured: c4=27 retries,
// c8=67, c12=95, c16=140). We therefore adapt (AIMD, like TCP): start at
// GEMINI_CONCURRENCY_START, +1 after every 10 clean successes, multiplicative
// decrease (x0.6) on each rate-limit event, bounded to [MIN, MAX].
// Setting GEMINI_CONCURRENCY pins a fixed value (used by benchmarks).
function envInt(name: string, fallback: number | null, min: number, max: number): number | null {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < min || n > max) {
    console.warn(`Ignoring invalid ${name}="${raw}" (expected integer in ${min}..${max})`);
    return fallback;
  }
  return n;
}
const FIXED_CONCURRENCY = envInt("GEMINI_CONCURRENCY", null, 1, 64);
const ADAPT_MIN = 3;
const ADAPT_MAX = envInt("GEMINI_CONCURRENCY_MAX", 16, ADAPT_MIN, 64)!;
const ADAPT_START = Math.min(ADAPT_MAX, envInt("GEMINI_CONCURRENCY_START", 8, ADAPT_MIN, 64)!);
const SUCCESSES_PER_INCREASE = 10;
const DECREASE_COOLDOWN_MS = 3000;

const dynamicLimiter = createDynamicLimiter(FIXED_CONCURRENCY ?? ADAPT_START);
const geminiLimit = dynamicLimiter.run;

let cleanSuccesses = 0;
let lastDecreaseAt = 0;

function adaptOnSuccess() {
  if (FIXED_CONCURRENCY !== null) return;
  cleanSuccesses++;
  if (cleanSuccesses >= SUCCESSES_PER_INCREASE && dynamicLimiter.getLimit() < ADAPT_MAX) {
    cleanSuccesses = 0;
    dynamicLimiter.setLimit(dynamicLimiter.getLimit() + 1);
  }
}

function adaptOnRateLimit() {
  if (FIXED_CONCURRENCY !== null) return;
  cleanSuccesses = 0;
  const now = Date.now();
  if (now - lastDecreaseAt < DECREASE_COOLDOWN_MS) return;
  lastDecreaseAt = now;
  const next = Math.max(ADAPT_MIN, Math.floor(dynamicLimiter.getLimit() * 0.6));
  if (next < dynamicLimiter.getLimit()) {
    console.log(`[adaptive] rate limit hit — concurrency ${dynamicLimiter.getLimit()} → ${next}`);
    dynamicLimiter.setLimit(next);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("RATELIMIT_EXCEEDED") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("429")
  );
}

// Counters for observability (reported per process run in logs)
let rateLimitRetries = 0;
let rateLimitWaitMs = 0;
export function getRateLimitRetries() {
  return rateLimitRetries;
}
export function getRateLimitWaitMs() {
  return rateLimitWaitMs;
}
// Hooks invoked by generateWithRetry (wired to the adaptive limiter above)
const onRateLimit: (() => void) | undefined = adaptOnRateLimit;
const onApiSuccess: (() => void) | undefined = adaptOnSuccess;

/**
 * Call Gemini with automatic retry + exponential backoff on rate-limit errors
 */
async function generateWithRetry(
  request: Parameters<typeof ai.models.generateContent>[0],
  maxRetries = 5
): Promise<Awaited<ReturnType<typeof ai.models.generateContent>>> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await ai.models.generateContent(request);
      if (attempt === 0) onApiSuccess?.();
      return res;
    } catch (error) {
      lastError = error;
      if (!isRateLimitError(error)) {
        throw error;
      }
      // Every 429 counts and feeds the adaptive limiter — including the final
      // attempt, which would otherwise silently skip accounting before throwing.
      rateLimitRetries++;
      onRateLimit?.();
      if (attempt === maxRetries) {
        throw error;
      }
      // Exponential backoff with jitter: ~2s, 4s, 8s, 16s, 32s
      const delay = Math.min(2000 * 2 ** attempt, 32000) + Math.random() * 1000;
      console.warn(`Rate limited, retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 1}/${maxRetries})...`);
      rateLimitWaitMs += delay;
      await sleep(delay);
    }
  }
  throw lastError;
}

// Initialize Gemini AI client using Replit AI Integrations
const ai = new GoogleGenAI({
  apiKey: process.env.AI_INTEGRATIONS_GEMINI_API_KEY!,
  httpOptions: {
    apiVersion: "",
    baseUrl: process.env.AI_INTEGRATIONS_GEMINI_BASE_URL!,
  },
});

export interface PageExtractionResult {
  page_number: number;
  [key: string]: unknown;
  error?: string;
}

export interface ProgressCallback {
  (progress: {
    currentPage: number;
    totalPages: number;
    status: "converting" | "analyzing" | "extracting" | "complete" | "error";
    message: string;
  }): void;
}

/**
 * Get total pages in PDF
 */
export async function getPdfPageCount(pdfPath: string): Promise<number> {
  try {
    const { stdout } = await execAsync(`pdfinfo "${pdfPath}" | grep Pages | awk '{print $2}'`);
    return parseInt(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

// Process-wide budget for parallel pdftoppm workers, shared by ALL concurrent
// conversions (jobs/batches). Configurable via PDF_CONVERT_WORKERS; defaults
// to the core count, capped at 8.
const CONVERT_WORKER_BUDGET = envInt("PDF_CONVERT_WORKERS", Math.min(os.cpus().length || 1, 8), 1, 32)!;
const convertLimiter = createLimiter(CONVERT_WORKER_BUDGET);

/**
 * Convert PDF to images using pdftoppm (poppler).
 * A single pdftoppm process is single-threaded: on a multi-core machine it
 * leaves the other cores idle and the conversion of a 100-page PDF becomes
 * the bottleneck the user sees as a stuck progress bar. We split the page
 * range across parallel pdftoppm workers (one per core, capped), which is
 * safe because pdftoppm numbers output files by absolute page number, so
 * ordering is preserved regardless of which worker produced a page.
 */
export async function convertPdfToImages(pdfPath: string, maxPages?: number): Promise<string[]> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-images-"));
  const outputPrefix = path.join(tempDir, "page");
  const DPI = 72; // Low DPI for fastest conversion, sufficient for text extraction

  try {
    // JPEG q85 instead of PNG: ~17x faster conversion, ~3x smaller uploads,
    // no measurable difference in text/handwriting extraction (see benchmark)
    const totalPages = await getPdfPageCount(pdfPath);
    const lastPage = maxPages && maxPages > 0 ? Math.min(maxPages, totalPages || maxPages) : totalPages;
    // At least ~4 pages per worker so tiny PDFs don't pay process-spawn overhead
    const workers = Math.max(1, Math.min(CONVERT_WORKER_BUDGET, Math.ceil((lastPage || 1) / 4)));

    const base = `pdftoppm -jpeg -jpegopt quality=85 -r ${DPI}`;
    if (workers <= 1 || !lastPage) {
      // Fallback: page count unknown or single core — original sequential path
      const cmd = lastPage
        ? `${base} -l ${lastPage} "${pdfPath}" "${outputPrefix}"`
        : `${base} "${pdfPath}" "${outputPrefix}"`;
      console.log(`Converting PDF to images at ${DPI} DPI: ${cmd}`);
      await execAsync(cmd, { maxBuffer: 50 * 1024 * 1024 });
    } else {
      const chunk = Math.ceil(lastPage / workers);
      const jobs: Promise<unknown>[] = [];
      for (let first = 1; first <= lastPage; first += chunk) {
        const last = Math.min(first + chunk - 1, lastPage);
        // The shared limiter caps pdftoppm processes ACROSS all concurrent
        // jobs/batches, so simultaneous uploads cannot multiply CPU pressure.
        jobs.push(
          convertLimiter(() =>
            execAsync(`${base} -f ${first} -l ${last} "${pdfPath}" "${outputPrefix}"`, {
              maxBuffer: 50 * 1024 * 1024,
            })
          )
        );
      }
      console.log(
        `Converting PDF to images at ${DPI} DPI: ${lastPage} pages across ${jobs.length} pdftoppm workers (global budget ${CONVERT_WORKER_BUDGET})`
      );
      // allSettled: wait for EVERY worker to finish before touching the temp
      // dir — Promise.all would let siblings keep writing during cleanup.
      const settled = await Promise.allSettled(jobs);
      const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
      if (failed) throw failed.reason;
    }

    // Get all generated image files
    const files = fs.readdirSync(tempDir);
    const imageFiles = files
      .filter((f) => f.endsWith(".jpg") || f.endsWith(".jpeg") || f.endsWith(".png"))
      .sort((a, b) => {
        // Extract page numbers for proper sorting
        const numA = parseInt(a.match(/\d+/)?.[0] || "0");
        const numB = parseInt(b.match(/\d+/)?.[0] || "0");
        return numA - numB;
      })
      .map((f) => path.join(tempDir, f));

    console.log(`Converted ${imageFiles.length} pages to images`);
    return imageFiles;
  } catch (error) {
    console.error("PDF conversion error:", error);
    // Clean up temp directory on error
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Rotation: sample-first strategy                                     */
/*                                                                     */
/* Scanned batches are oriented uniformly, so instead of running       */
/* tesseract OSD on every page (which capped effective parallelism at  */
/* rotationLimit=4), we OSD only the first ROTATION_SAMPLE_PAGES.      */
/* If a clear majority emerges, the remaining pages get that angle     */
/* applied directly (a cheap magick -rotate, or nothing when 0°).      */
/* Safety net: pages whose extraction fails or comes back empty are    */
/* re-OSD'd individually and re-extracted once.                        */
/* ------------------------------------------------------------------ */

// Separate limiter for CPU-heavy OSD/rotation work (4 of 8 cores)
const rotationLimit = createLimiter(4);

const ROTATION_SAMPLE_PAGES = 10;
// Majority is trusted when >=3 detections agree at >=70%
const MIN_DETECTIONS = 3;
const MAJORITY_RATIO = 0.7;

export interface RotationState {
  tally: Map<number, number>;
  /** undefined = not decided yet; null = no clear majority (per-page OSD); number = established angle */
  established: number | null | undefined;
  sampleReserved: number;
  sampleCompleted: number;
  decision: Promise<void>;
  resolveDecision: () => void;
  // instrumentation
  osdRuns: number;
  osdMs: number;
  upscaleRetries: number;
  skippedOsd: number;
}

export function createRotationState(): RotationState {
  let resolveDecision!: () => void;
  const decision = new Promise<void>((r) => (resolveDecision = r));
  return {
    tally: new Map(),
    established: undefined,
    sampleReserved: 0,
    sampleCompleted: 0,
    decision,
    resolveDecision,
    osdRuns: 0,
    osdMs: 0,
    upscaleRetries: 0,
    skippedOsd: 0,
  };
}

async function detectRotation(imagePath: string, state?: RotationState): Promise<number | null> {
  const t0 = Date.now();
  try {
    const { stdout, stderr } = await execAsync(
      `tesseract "${imagePath}" - --psm 0`,
      { maxBuffer: 5 * 1024 * 1024 }
    );
    const match = `${stdout}\n${stderr}`.match(/Rotate:\s*(\d+)/);
    return match ? parseInt(match[1]) : null;
  } catch {
    return null; // e.g. "Too few characters" on sparse pages
  } finally {
    if (state) {
      state.osdRuns++;
      state.osdMs += Date.now() - t0;
    }
  }
}

/**
 * Full OSD pipeline on one page: detect (with 2x upscale fallback), rotate.
 * Returns { angle, detected }: `detected` is true only for a real OSD reading
 * (not the majority fallback), so the tally stays honest.
 */
async function fullOsdRotate(
  imagePath: string,
  state: RotationState,
  fallbackAngle?: number
): Promise<{ angle: number | null; detected: boolean }> {
  try {
    let angle = await detectRotation(imagePath, state);
    let detected = angle !== null;

    // Fallback: OSD often fails on sparse/low-res pages ("Too few characters").
    // Retry on a 2x upscaled copy which gives tesseract more to work with.
    if (angle === null) {
      state.upscaleRetries++;
      const upscaled = imagePath.replace(/\.(png|jpe?g)$/, "_osd.$1");
      try {
        await execAsync(`magick "${imagePath}" -resize 200% "${upscaled}"`);
        angle = await detectRotation(upscaled, state);
        detected = angle !== null;
      } finally {
        fs.rmSync(upscaled, { force: true });
      }
    }

    // Last resort: majority orientation of the document so far
    if (angle === null && fallbackAngle !== undefined) {
      angle = fallbackAngle;
      console.log(`Using document-level fallback rotation ${angle}° for ${path.basename(imagePath)}`);
    }

    if (angle && angle % 360 !== 0) {
      // tesseract "Rotate" = degrees to rotate the image clockwise to fix it
      await execAsync(`magick "${imagePath}" -rotate ${angle} "${imagePath}"`);
      console.log(`Auto-rotated ${path.basename(imagePath)} by ${angle}°`);
    }
    return { angle, detected };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`Orientation detection skipped for ${path.basename(imagePath)}: ${msg.slice(0, 200)}`);
    return { angle: null, detected: false };
  }
}

function getMajority(state: RotationState): { angle: number; ratio: number; total: number } | null {
  let best: number | undefined;
  let bestCount = 0;
  let total = 0;
  state.tally.forEach((count, angle) => {
    total += count;
    if (count > bestCount) {
      bestCount = count;
      best = angle;
    }
  });
  if (best === undefined || total === 0) return null;
  return { angle: best, ratio: bestCount / total, total };
}

function maybeDecide(state: RotationState) {
  if (state.established !== undefined) return;
  if (state.sampleCompleted < state.sampleReserved || state.sampleReserved < ROTATION_SAMPLE_PAGES) {
    // Non-sample pages only exist once sampleReserved hits ROTATION_SAMPLE_PAGES,
    // so nobody is waiting on `decision` before that point.
    return;
  }
  const majority = getMajority(state);
  if (majority && majority.total >= MIN_DETECTIONS && majority.ratio >= MAJORITY_RATIO) {
    state.established = majority.angle;
    console.log(
      `Rotation majority established: ${majority.angle}° (${Math.round(majority.ratio * 100)}% of ${majority.total} detections) — skipping OSD on remaining pages`
    );
  } else {
    state.established = null;
    console.log(
      `No clear rotation majority (${majority ? `${Math.round(majority.ratio * 100)}% of ${majority.total}` : "0 detections"}) — keeping per-page OSD`
    );
  }
  state.resolveDecision();
}

/**
 * Rotate one page according to the sample-first strategy.
 * Returns true if OSD was skipped for this page (majority angle applied blindly).
 */
async function rotatePage(imagePath: string, state: RotationState): Promise<boolean> {
  // Reserve a sample slot synchronously-ish: established===undefined and slots left
  const isSample = state.established === undefined && state.sampleReserved < ROTATION_SAMPLE_PAGES
    ? (state.sampleReserved++, true)
    : false;

  if (isSample) {
    const majorityFallback = getMajority(state);
    const { angle, detected } = await fullOsdRotate(
      imagePath,
      state,
      majorityFallback && majorityFallback.total >= MIN_DETECTIONS ? majorityFallback.angle : undefined
    );
    if (detected && angle !== null) {
      state.tally.set(angle, (state.tally.get(angle) || 0) + 1);
    }
    state.sampleCompleted++;
    maybeDecide(state);
    return false;
  }

  // Not a sample page: wait for the sampling decision
  if (state.established === undefined) {
    await state.decision;
  }

  if (state.established !== null && state.established !== undefined) {
    state.skippedOsd++;
    if (state.established % 360 !== 0) {
      // Keep a pristine copy so the safety net can recover WITHOUT a lossy
      // double re-encode (rotate back + rotate again) if the majority angle
      // turns out to be wrong for this page.
      fs.copyFileSync(imagePath, `${imagePath}.orig`);
      await execAsync(`magick "${imagePath}" -rotate ${state.established} "${imagePath}"`);
    }
    return true;
  }

  // No majority: full per-page OSD as before
  const majorityFallback = getMajority(state);
  const { angle, detected } = await fullOsdRotate(
    imagePath,
    state,
    majorityFallback && majorityFallback.total >= MIN_DETECTIONS ? majorityFallback.angle : undefined
  );
  if (detected && angle !== null) {
    state.tally.set(angle, (state.tally.get(angle) || 0) + 1);
  }
  return false;
}

/**
 * Extract data from a single page image using Gemini AI
 */
export interface ExtractionOptions {
  /** Gemini thinking budget in tokens. undefined = model default (dynamic). */
  thinkingBudget?: number;
}

async function extractFromPage(
  imagePath: string,
  pageNumber: number,
  requestedFields: string,
  options: ExtractionOptions = {}
): Promise<PageExtractionResult> {
  try {
    // Read image and convert to base64
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString("base64");
    const mimeType = imagePath.endsWith(".png") ? "image/png" : "image/jpeg";

    const prompt = `Extract from page ${pageNumber}: ${requestedFields}. Return JSON only: {"page_number":${pageNumber},...fields}. Use null if missing.
Notes:
- If the page appears rotated or upside down, mentally rotate it and still extract the data.
- Read handwritten text carefully, including cursive French handwriting.
- For "somme_en_toutes_lettres" (amount written in words on a cheque, e.g. "Trente neuf euro quatre vingt huit"), transcribe the handwritten words exactly as written.
- For "montant_chiffres": the numeric amount written in the box on the right of a cheque, as a string exactly as written. Handwritten boxes often use "€" or "E" as the DECIMAL SEPARATOR (e.g. "24E89" or "24€89" means 24.89, NOT 2489). Transcribe literally, do not normalize.
- For "montant_verifie": the amount from the NUMERIC BOX as a plain JSON number with a decimal point (e.g. 24.89), never a string. Remember "€"/"E" can be the decimal separator ("24E89" = 24.89, not 2489) and handwritten digits are easily confused (2 vs 8, 1 vs 7, 4 vs 9) — read the box carefully. Use the amount in words ONLY if the box is absent or unreadable. NEVER return 0 unless zero is explicitly written. If neither is readable, return null.
- For "montant_lettres_valeur": the amount in words converted to a plain JSON number (e.g. "vingt quatre euros quatre vingt neuf centimes" = 24.89). Do NOT reconcile it with the box — report your reading of the words alone. null if the words are unreadable or missing.
- For "montant_concordance": true if the amount in words matches the numeric amount, false if they differ, null if either is missing.
- Never drop a decimal separator from any euro amount (e.g. "total_price" printed "64,87" must never become "6487"). Transcribe it as written; if none is visible, do not invent one.
- For "nom_client": ALWAYS take the client's full exact name from the order form ("Bon de Commande") — the printed name under the N° Client / Code Avantage header (e.g. "Monsieur Francois VITRY"). NEVER take it from a cheque: the name on a cheque may be incomplete or different. If the page is a cheque (no order form), set nom_client to null.`;

    const response = await generateWithRetry({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType,
                data: base64Image,
              },
            },
          ],
        },
      ],
      config: {
        // Deterministic output: same page -> same reading, and fewer
        // "creative" misreadings of handwriting
        temperature: 0,
        // Ask for native JSON output: no markdown fences, far fewer
        // truncated/broken responses to repair
        responseMimeType: "application/json",
        ...(options.thinkingBudget !== undefined
          ? { thinkingConfig: { thinkingBudget: options.thinkingBudget } }
          : {}),
      },
    });

    const text = response.text || "";

    // Clean up the response - remove markdown code blocks if present
    let cleanedText = text
      .replace(/```json\s*/g, "")
      .replace(/```\s*/g, "")
      .trim();

    // Try to parse as JSON, with repair for truncated responses
    try {
      const parsed = JSON.parse(cleanedText);
      return fixLostSeparator({
        ...parsed,
        page_number: pageNumber,
      });
    } catch (parseError) {
      // Try to repair truncated JSON
      let repairedText = cleanedText;

      // Count open brackets and braces
      const openBraces = (repairedText.match(/\{/g) || []).length;
      const closeBraces = (repairedText.match(/\}/g) || []).length;
      const openBrackets = (repairedText.match(/\[/g) || []).length;
      const closeBrackets = (repairedText.match(/\]/g) || []).length;

      // Check if we're in the middle of a string (odd number of unescaped quotes)
      const quoteMatches = repairedText.match(/(?<!\\)"/g) || [];
      if (quoteMatches.length % 2 !== 0) {
        repairedText += '"';
      }

      // Close any open brackets/braces
      for (let i = 0; i < openBrackets - closeBrackets; i++) {
        repairedText += ']';
      }
      for (let i = 0; i < openBraces - closeBraces; i++) {
        repairedText += '}';
      }

      // Remove trailing comma before closing brace/bracket
      repairedText = repairedText.replace(/,\s*([}\]])/g, '$1');

      try {
        const parsed = JSON.parse(repairedText);
        return fixLostSeparator({
          ...parsed,
          page_number: pageNumber,
          _repaired: true,
        });
      } catch {
        // Last resort: extract what we can with regex
        const extractField = (field: string): string | null => {
          const regex = new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`, 'i');
          const match = cleanedText.match(regex);
          return match ? match[1] : null;
        };

        return {
          page_number: pageNumber,
          num_client: extractField('num_client'),
          nom_client: extractField('nom_client'),
          error: `Partial extraction (response truncated)`,
        };
      }
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return {
      page_number: pageNumber,
      error: `API error: ${errorMessage}`,
    };
  }
}

/**
 * Deterministic guard against a LOST DECIMAL SEPARATOR in the cheque box.
 * If the box value is a plain integer exactly 100x too big AND dividing by 100
 * makes its euro part match the euros read in words, the separator was lost:
 * restore it on montant_verifie only. This is NOT arbitration — a mere
 * disagreement between words and box changes nothing (e.g. words 20.88 vs box
 * 29.88: 0.2988 has euro part 0, not 20 — untouched). montant_chiffres stays
 * the literal transcription.
 */
export function fixLostSeparator(page: PageExtractionResult): PageExtractionResult {
  const v = page.montant_verifie;
  const w = page.montant_lettres_valeur;
  const literal = page.montant_chiffres;
  // Only a separator can be "lost" if the literal box transcription shows
  // NO separator at all: digits only (no comma/period/space/€/E/dash).
  // "6 487,00" or "568 98" prove a visible separator — never touched.
  const separatorless =
    typeof literal === "string" && /^\d{3,}$/.test(literal.trim());
  if (
    separatorless &&
    typeof v === "number" &&
    typeof w === "number" &&
    Number.isInteger(v) &&
    v >= 100 &&
    v !== w &&
    Math.floor(v / 100) === Math.floor(w)
  ) {
    const fixed = v / 100;
    console.log(
      `[separator-guard] page ${page.page_number}: box ${v} vs words ${w} → montant_verifie=${fixed}`
    );
    return { ...page, montant_verifie: fixed };
  }
  return page;
}

/**
 * Parse a euro amount that may come as a number or a literal transcription
 * ("64,87", "64.87 €", "144 83", "64€90", "24E89"). On these documents a
 * space, comma, period, dash, "€" or "E" between the euro part and exactly
 * two digits is a DECIMAL separator — never thousands grouping (the client's
 * own case: "54 87" must be 54.87, not 5487). Anything ambiguous → null.
 */
export function parseEuroNumber(x: unknown): number | null {
  if (typeof x === "number" && Number.isFinite(x)) return x;
  if (typeof x !== "string") return null;
  const s = x.trim().replace(/^€\s*/, "").replace(/[\s€.,-]+$/, "");
  // euros + decimal separator + exactly two cent digits
  let m = s.match(/^(\d{1,6})\s*[\s,.\u20AC€E-]+\s*(\d{2})$/i);
  if (m) return parseInt(m[1], 10) + parseInt(m[2], 10) / 100;
  // bare integer euros, no separator at all
  m = s.match(/^(\d{1,6})$/);
  if (m) return parseInt(m[1], 10);
  return null;
}

/**
 * Second lost-separator guard, NUMERIC witness (client spec): a cheque whose
 * box reads exactly 100x the order total of the paired page has lost its
 * separator — no lock on the literal transcription here, because the witness
 * is a number, not a cursive reading. The ratio must be EXACT to the cent
 * (box = total × 100); any other disagreement changes nothing (repair, not
 * arbitration). The witness page must be an order page (no cheque box of its
 * own) adjacent to the cheque. Only montant_verifie is restored;
 * montant_chiffres stays the literal transcription.
 */
export function applyPairGuard(pages: PageExtractionResult[]): PageExtractionResult[] {
  const byNum = new Map(pages.map((p) => [p.page_number, p]));
  return pages.map((page) => {
    const v = page.montant_verifie;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return page;
    for (const d of [1, -1]) {
      const nb = byNum.get(page.page_number + d);
      // The witness must be an order page, not another cheque (a cheque page
      // can hallucinate total_price from its own box).
      if (!nb || nb.montant_verifie != null) continue;
      const t = parseEuroNumber(nb.total_price);
      if (t === null || t <= 0 || t === v) continue;
      if (Math.round(v * 100) === Math.round(t * 100) * 100) {
        const fixed = Math.round(t * 100) / 100;
        console.log(
          `[pair-guard] page ${page.page_number}: box ${v} = 100x order total ${t} (page ${nb.page_number}) → montant_verifie=${fixed}`
        );
        return { ...page, montant_verifie: fixed };
      }
    }
    return page;
  });
}

/**
 * Structural completeness check (client case: an unread cheque/order pair on
 * pages 55/56 sailed through unnoticed because downstream controls only see
 * pages that produced data). Every page must be classifiable as a cheque or
 * an order; in a paired lot, every cheque must have an adjacent order and
 * vice-versa. Pages that fail are reported as anomalies — the tool must say
 * "this page produced nothing, check it by hand" instead of staying silent.
 */
export function computePageAnomalies(
  pages: PageExtractionResult[]
): { page_number: number; raison: string }[] {
  const nonEmpty = (v: unknown) => v !== null && v !== undefined && v !== "";
  const isCheque = (p: PageExtractionResult) =>
    nonEmpty(p.montant_verifie) || nonEmpty(p.montant_chiffres) ||
    nonEmpty(p.somme_en_toutes_lettres) || nonEmpty(p.check_number);
  const isOrder = (p: PageExtractionResult) =>
    !isCheque(p) && (nonEmpty(p.total_price) || nonEmpty(p.order_number) || nonEmpty(p.num_client));

  const cheques = pages.filter(isCheque);
  const orders = pages.filter(isOrder);
  const pairedLot = cheques.length > 0 && orders.length > 0;
  const byNum = new Map(pages.map((p) => [p.page_number, p]));
  const hasAdjacent = (p: PageExtractionResult, pred: (q: PageExtractionResult) => boolean) =>
    [1, -1].some((d) => {
      const nb = byNum.get(p.page_number + d);
      return nb !== undefined && pred(nb);
    });

  const anomalies: { page_number: number; raison: string }[] = [];
  for (const p of pages) {
    if (p.error) {
      anomalies.push({ page_number: p.page_number, raison: `Erreur d'extraction — page non lue (${p.error})` });
    } else if (isEmptyResult(p)) {
      anomalies.push({ page_number: p.page_number, raison: "Aucune donnée lue — page à vérifier manuellement" });
    } else if (pairedLot && isCheque(p) && !hasAdjacent(p, isOrder)) {
      anomalies.push({ page_number: p.page_number, raison: "Chèque sans bon de commande adjacent — paire incomplète" });
    } else if (pairedLot && isOrder(p) && !hasAdjacent(p, isCheque)) {
      anomalies.push({ page_number: p.page_number, raison: "Bon de commande sans chèque adjacent — paiement possiblement non saisi" });
    } else if (pairedLot && !isCheque(p) && !isOrder(p)) {
      anomalies.push({ page_number: p.page_number, raison: "Page ni chèque ni bon de commande — à vérifier manuellement" });
    }
  }
  return anomalies;
}

/** True when a result has no usable data (all requested fields null/empty). */
function isEmptyResult(result: PageExtractionResult): boolean {
  if (result.error) return true;
  for (const [key, value] of Object.entries(result)) {
    if (key === "page_number" || key === "_repaired" || key === "error") continue;
    if (value !== null && value !== undefined && value !== "") return false;
  }
  return true;
}

/**
 * Process a set of page images (already converted) against Gemini.
 * `firstPageNumber` allows batches: images are numbered from that offset.
 * Rotation state is shared across batches of the same job.
 */
export async function processImages(
  imageFiles: string[],
  firstPageNumber: number,
  requestedFields: string,
  rotation: RotationState,
  onPageDone?: (result: PageExtractionResult) => void,
  options: ExtractionOptions = {}
): Promise<PageExtractionResult[]> {
  // Start rotation for ALL pages immediately (bounded by rotationLimit) so
  // it runs in parallel with earlier pages' AI calls. With the sample-first
  // strategy only ~10 pages per job pay the OSD cost; the rest apply the
  // established angle instantly.
  const rotationPromises = imageFiles.map((imagePath) =>
    rotationLimit(() => rotatePage(imagePath, rotation))
  );

  // Instrumentation: decompose the "silence" between conversion and first page
  const t0 = Date.now();
  const retries0 = rateLimitRetries;
  const retryWait0 = rateLimitWaitMs;
  let firstPageMs: number | null = null;
  let rotWaitMsTotal = 0;
  let apiMsTotal = 0;
  let queueWaitMsTotal = 0;

  const extractionPromises = imageFiles.map((imagePath, index) => {
    const pageNumber = firstPageNumber + index;
    const tQueued = Date.now();

    return geminiLimit(async () => {
      queueWaitMsTotal += Date.now() - tQueued;
      // Make sure this page's rotation is done before sending to the AI
      const tRot = Date.now();
      const osdSkipped = await rotationPromises[index];
      rotWaitMsTotal += Date.now() - tRot;
      // API time excludes retry backoff sleeps (tracked separately via the
      // process-wide rateLimitWaitMs delta around each call).
      let tApi = Date.now();
      let wait0 = rateLimitWaitMs;
      let result = await extractFromPage(imagePath, pageNumber, requestedFields, options);
      apiMsTotal += Date.now() - tApi - (rateLimitWaitMs - wait0);

      // Safety net: if OSD was skipped for this page and the extraction came
      // back empty/failed, the majority angle may have been wrong for it.
      // Re-run full OSD on this page and re-extract once.
      if (osdSkipped && isEmptyResult(result)) {
        console.warn(`Page ${pageNumber}: empty result after skipped OSD — re-running per-page OSD`);
        // Restore the pristine pre-rotation copy if one exists (lossless undo)
        const orig = `${imagePath}.orig`;
        if (fs.existsSync(orig)) {
          fs.copyFileSync(orig, imagePath);
        }
        await rotationLimit(() => fullOsdRotate(imagePath, rotation));
        tApi = Date.now();
        wait0 = rateLimitWaitMs;
        result = await extractFromPage(imagePath, pageNumber, requestedFields, options);
        apiMsTotal += Date.now() - tApi - (rateLimitWaitMs - wait0);
      }

      if (firstPageMs === null) {
        firstPageMs = Date.now() - t0;
        console.log(`[timing] first page extracted at ${(firstPageMs / 1000).toFixed(1)}s (page ${pageNumber})`);
      }
      onPageDone?.(result);
      return result;
    });
  });

  let results = await Promise.all(extractionPromises);
  results.sort((a, b) => a.page_number - b.page_number);
  results = applyPairGuard(results);

  const n = imageFiles.length || 1;
  console.log(
    `[rotation] osdRuns=${rotation.osdRuns} osdTime=${(rotation.osdMs / 1000).toFixed(1)}s upscaleRetries=${rotation.upscaleRetries} skippedOsd=${rotation.skippedOsd} established=${rotation.established}`
  );
  console.log(
    `[timing] pages=${n} total=${((Date.now() - t0) / 1000).toFixed(1)}s firstPage=${firstPageMs !== null ? ((firstPageMs as number) / 1000).toFixed(1) : "?"}s | per-page avg: queueWait=${(queueWaitMsTotal / n / 1000).toFixed(1)}s rotationWait=${(rotWaitMsTotal / n / 1000).toFixed(1)}s api=${(apiMsTotal / n / 1000).toFixed(1)}s | rateLimitRetries(process-wide delta)=${rateLimitRetries - retries0} retryWait(process-wide delta)=${((rateLimitWaitMs - retryWait0) / 1000).toFixed(1)}s concurrency=${FIXED_CONCURRENCY !== null ? `fixed:${FIXED_CONCURRENCY}` : `adaptive:${dynamicLimiter.getLimit()}(end)`}`
  );

  return results;
}

/**
 * Process a PDF file and extract data from all pages
 */
export async function processPdf(
  pdfPath: string,
  requestedFields: string,
  onProgress?: ProgressCallback,
  maxPages?: number,
  options: ExtractionOptions = {}
): Promise<PageExtractionResult[]> {
  let imageFiles: string[] = [];
  let tempDir = "";

  try {
    // Get total page count first
    const totalPdfPages = await getPdfPageCount(pdfPath);
    const pagesToProcess = maxPages && maxPages > 0 ? Math.min(maxPages, totalPdfPages) : totalPdfPages;

    console.log(`PDF has ${totalPdfPages} pages, will process ${pagesToProcess} pages`);

    // Step 1: Convert PDF to images
    onProgress?.({
      currentPage: 0,
      totalPages: pagesToProcess,
      status: "converting",
      message: `Converting ${pagesToProcess} of ${totalPdfPages} pages to images...`,
    });

    imageFiles = await convertPdfToImages(pdfPath, maxPages);
    tempDir = path.dirname(imageFiles[0] || "");
    const totalPages = imageFiles.length;

    if (totalPages === 0) {
      throw new Error("No pages found in PDF");
    }

    onProgress?.({
      currentPage: 0,
      totalPages,
      status: "analyzing",
      message: `Found ${totalPages} pages. Processing in parallel...`,
    });

    // Step 2: Process pages in parallel
    let completedPages = 0;
    const rotation = createRotationState();

    const results = await processImages(
      imageFiles,
      1,
      requestedFields,
      rotation,
      () => {
        completedPages++;
        onProgress?.({
          currentPage: completedPages,
          totalPages,
          status: "extracting",
          message: `Extracted ${completedPages} of ${totalPages} pages...`,
        });
      },
      options
    );

    onProgress?.({
      currentPage: totalPages,
      totalPages,
      status: "complete",
      message: "Extraction complete!",
    });

    return results;
  } finally {
    // Clean up temporary image files
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {
        // Ignore cleanup errors
      }
    }
  }
}
