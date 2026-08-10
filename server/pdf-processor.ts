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

// Concurrency limit for parallel Gemini API calls
// (8 concurrent — retries with backoff absorb occasional rate limits)
const geminiLimit = createLimiter(8);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("RATELIMIT_EXCEEDED") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("429")
  );
}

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
      return await ai.models.generateContent(request);
    } catch (error) {
      lastError = error;
      if (!isRateLimitError(error) || attempt === maxRetries) {
        throw error;
      }
      // Exponential backoff with jitter: ~2s, 4s, 8s, 16s, 32s
      const delay = Math.min(2000 * 2 ** attempt, 32000) + Math.random() * 1000;
      console.warn(`Rate limited, retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 1}/${maxRetries})...`);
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
async function getPdfPageCount(pdfPath: string): Promise<number> {
  try {
    const { stdout } = await execAsync(`pdfinfo "${pdfPath}" | grep Pages | awk '{print $2}'`);
    return parseInt(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

/**
 * Convert PDF to images using pdftoppm (poppler)
 * Uses lower DPI (120) for faster processing while maintaining readability
 */
async function convertPdfToImages(pdfPath: string, maxPages?: number): Promise<string[]> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-images-"));
  const outputPrefix = path.join(tempDir, "page");
  const DPI = 72; // Low DPI for fastest conversion, sufficient for text extraction

  try {
    // JPEG q85 instead of PNG: ~17x faster conversion, ~3x smaller uploads,
    // no measurable difference in text/handwriting extraction (see benchmark)
    let cmd = `pdftoppm -jpeg -jpegopt quality=85 -r ${DPI} "${pdfPath}" "${outputPrefix}"`;
    if (maxPages && maxPages > 0) {
      cmd = `pdftoppm -jpeg -jpegopt quality=85 -r ${DPI} -l ${maxPages} "${pdfPath}" "${outputPrefix}"`;
    }
    
    console.log(`Converting PDF to images at ${DPI} DPI: ${cmd}`);
    await execAsync(cmd, { maxBuffer: 50 * 1024 * 1024 });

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

/**
 * Detect page orientation with tesseract OSD and auto-rotate the image
 * so upside-down or sideways pages become readable in portrait.
 */
// Separate limiter for CPU-heavy OSD/rotation work (4 of 8 cores)
const rotationLimit = createLimiter(4);

async function detectRotation(imagePath: string): Promise<number | null> {
  try {
    const { stdout, stderr } = await execAsync(
      `tesseract "${imagePath}" - --psm 0`,
      { maxBuffer: 5 * 1024 * 1024 }
    );
    const match = `${stdout}\n${stderr}`.match(/Rotate:\s*(\d+)/);
    return match ? parseInt(match[1]) : null;
  } catch {
    return null; // e.g. "Too few characters" on sparse pages
  }
}

/**
 * Returns the applied rotation angle (0 if none), or null if detection failed.
 */
async function autoRotateImage(imagePath: string, fallbackAngle?: number): Promise<number | null> {
  try {
    let angle = await detectRotation(imagePath);

    // Fallback: OSD often fails on sparse/low-res pages ("Too few characters").
    // Retry on a 2x upscaled copy which gives tesseract more to work with.
    if (angle === null) {
      const upscaled = imagePath.replace(/\.(png|jpe?g)$/, "_osd.$1");
      try {
        await execAsync(`magick "${imagePath}" -resize 200% "${upscaled}"`);
        angle = await detectRotation(upscaled);
      } finally {
        fs.rmSync(upscaled, { force: true });
      }
    }

    // Last resort: use the document-level majority orientation if provided
    // (scanned batches are usually rotated uniformly)
    if (angle === null && fallbackAngle !== undefined) {
      angle = fallbackAngle;
      console.log(`Using document-level fallback rotation ${angle}° for ${path.basename(imagePath)}`);
    }

    if (angle && angle % 360 !== 0) {
      // tesseract "Rotate" = degrees to rotate the image clockwise to fix it
      await execAsync(`magick "${imagePath}" -rotate ${angle} "${imagePath}"`);
      console.log(`Auto-rotated ${path.basename(imagePath)} by ${angle}°`);
    }
    return angle;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`Orientation detection skipped for ${path.basename(imagePath)}: ${msg.slice(0, 200)}`);
    return null;
  }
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
- For "montant_chiffres": the numeric amount written in the box on the right of a cheque (e.g. "64,87 €" or "126,72"), as a string exactly as written.
- For "montant_verifie": cross-check the amount in words against the numeric amount. Return the confirmed amount as a number (e.g. 64.87). If words and digits disagree or the words are unreadable, use the numeric amount from the box. If both are missing, use null.
- For "montant_concordance": true if the amount in words matches the numeric amount, false if they differ, null if either is missing.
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
      return {
        page_number: pageNumber,
        ...parsed,
      };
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
        return {
          page_number: pageNumber,
          ...parsed,
          _repaired: true,
        };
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

    // Step 2: Process pages in parallel with concurrency limit
    let completedPages = 0;

    // Rolling tally of detected orientations for document-level fallback:
    // scanned batches are usually rotated uniformly, so when detection fails
    // on a sparse page we reuse the majority angle detected so far.
    const rotationTally = new Map<number, number>();
    const getMajorityRotation = (): number | undefined => {
      let best: number | undefined;
      let bestCount = 0;
      let total = 0;
      rotationTally.forEach((count, angle) => {
        total += count;
        if (count > bestCount) {
          bestCount = count;
          best = angle;
        }
      });
      // Only trust the majority once we have a few samples
      return total >= 3 ? best : undefined;
    };

    // Start rotation for ALL pages immediately (bounded by rotationLimit) so
    // it runs in parallel with earlier pages' AI calls instead of blocking
    // a Gemini slot while CPU work happens.
    const rotationPromises = imageFiles.map((imagePath) =>
      rotationLimit(async () => {
        const angle = await autoRotateImage(imagePath, getMajorityRotation());
        if (angle !== null) {
          rotationTally.set(angle, (rotationTally.get(angle) || 0) + 1);
        }
      })
    );

    const extractionPromises = imageFiles.map((imagePath, index) => {
      const pageNumber = index + 1;
      
      return geminiLimit(async () => {
        // Make sure this page's rotation is done before sending to the AI
        await rotationPromises[index];
        const result = await extractFromPage(imagePath, pageNumber, requestedFields, options);
        completedPages++;
        
        onProgress?.({
          currentPage: completedPages,
          totalPages,
          status: "extracting",
          message: `Extracted ${completedPages} of ${totalPages} pages...`,
        });
        
        return result;
      });
    });

    const results = await Promise.all(extractionPromises);
    
    // Sort results by page number
    results.sort((a, b) => a.page_number - b.page_number);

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
