import { GoogleGenAI } from "@google/genai";
import { exec } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const execAsync = promisify(exec);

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
 */
async function convertPdfToImages(pdfPath: string, maxPages?: number): Promise<string[]> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-images-"));
  const outputPrefix = path.join(tempDir, "page");

  try {
    // Build command with optional page limit
    let cmd = `pdftoppm -png -r 150 "${pdfPath}" "${outputPrefix}"`;
    if (maxPages && maxPages > 0) {
      cmd = `pdftoppm -png -r 150 -l ${maxPages} "${pdfPath}" "${outputPrefix}"`;
    }
    
    console.log(`Converting PDF to images: ${cmd}`);
    await execAsync(cmd, { maxBuffer: 50 * 1024 * 1024 });

    // Get all generated image files
    const files = fs.readdirSync(tempDir);
    const imageFiles = files
      .filter((f) => f.endsWith(".png"))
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
 * Extract data from a single page image using Gemini AI
 */
async function extractFromPage(
  imagePath: string,
  pageNumber: number,
  requestedFields: string
): Promise<PageExtractionResult> {
  try {
    // Read image and convert to base64
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString("base64");
    const mimeType = "image/png";

    const prompt = `You are an expert document analyzer with OCR capabilities. Analyze page ${pageNumber} of this document carefully.

Your task is to extract the following information and return it as a JSON object:
${requestedFields}

IMPORTANT INSTRUCTIONS:
1. Read ALL text in the document, including handwritten text, printed text, and form fields.
2. For handwritten text, read it carefully character by character.
3. If a field contains a list of items (like products), return them as an array.
4. If a field is not found or not applicable to this page, use null.
5. Include "page_number": ${pageNumber} in your response.
6. Return ONLY valid JSON, no markdown formatting, no explanations.

Example response format:
{"page_number": ${pageNumber}, "field1": "value1", "field2": ["item1", "item2"], "field3": null}

Now analyze the document image and extract the requested fields.`;

    const response = await ai.models.generateContent({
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
    });

    const text = response.text || "";
    
    // Clean up the response - remove markdown code blocks if present
    let cleanedText = text
      .replace(/```json\s*/g, "")
      .replace(/```\s*/g, "")
      .trim();

    // Try to parse as JSON
    try {
      const parsed = JSON.parse(cleanedText);
      // Ensure page_number is included
      return {
        page_number: pageNumber,
        ...parsed,
      };
    } catch (parseError) {
      // If parsing fails, return error with raw text
      return {
        page_number: pageNumber,
        error: `Could not parse AI response: ${cleanedText.slice(0, 200)}`,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return {
      page_number: pageNumber,
      error: `Failed to analyze page: ${errorMessage}`,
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
  maxPages?: number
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
      message: `Found ${totalPages} pages. Starting analysis...`,
    });

    // Step 2: Process each page
    const results: PageExtractionResult[] = [];

    for (let i = 0; i < imageFiles.length; i++) {
      const pageNumber = i + 1;

      onProgress?.({
        currentPage: pageNumber,
        totalPages,
        status: "extracting",
        message: `Extracting data from page ${pageNumber} of ${totalPages}...`,
      });

      const pageResult = await extractFromPage(
        imageFiles[i],
        pageNumber,
        requestedFields
      );
      results.push(pageResult);

      // Small delay to avoid rate limiting
      if (i < imageFiles.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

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
