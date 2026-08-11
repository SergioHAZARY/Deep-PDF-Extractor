import type { Express } from "express";
import { createServer, type Server } from "http";
import multer from "multer";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  processPdf,
  processImages,
  applyPairGuard,
  computePageAnomalies,
  convertPdfToImages,
  createRotationState,
  type RotationState,
  type PageExtractionResult,
} from "./pdf-processor";
import { storage } from "./storage";
import { createJob, getJob, updateJobProgress, completeJob, failJob } from "./jobs";
import type { ExtractionResult, ProcessingProgress } from "@shared/schema";

// Context for jobs fed by client-side PDF batches (upload overlapped with processing)
interface BatchJobContext {
  fields: string;
  filename: string;
  totalPages: number;
  rotation: RotationState;
  results: PageExtractionResult[];
  completedPages: number;
  batchPromises: Promise<void>[];
  receivedStartPages: Set<number>;
  closed: boolean;
  failed: boolean;
  lastActivity: number;
}
const batchJobs = new Map<string, BatchJobContext>();

// Safety net: drop batch contexts abandoned mid-upload (client crashed or
// fell back to the legacy path) so they don't leak memory.
const BATCH_JOB_TTL_MS = 30 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  batchJobs.forEach((ctx, id) => {
    if (!ctx.closed && now - ctx.lastActivity > BATCH_JOB_TTL_MS) {
      failJob(id, "Upload abandoned (no batches received for 30 minutes)");
      batchJobs.delete(id);
    }
  });
}, 60 * 1000).unref?.();

// Configure multer for file uploads
const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "application/pdf") {
      cb(null, true);
    } else {
      cb(new Error("Only PDF files are allowed"));
    }
  },
});

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Parse fields intelligently to handle nested definitions
  const parseFields = (str: string): string[] => {
    const result: string[] = [];
    let current = "";
    let bracketDepth = 0;

    for (const char of str) {
      if (char === "[" || char === "{") {
        bracketDepth++;
        current += char;
      } else if (char === "]" || char === "}") {
        bracketDepth--;
        current += char;
      } else if (char === "," && bracketDepth === 0) {
        if (current.trim()) {
          result.push(current.trim());
        }
        current = "";
      } else {
        current += char;
      }
    }
    if (current.trim()) {
      result.push(current.trim());
    }
    return result;
  };

  // Background processing of an extraction job (runs after the HTTP response is sent)
  const runExtractionJob = async (
    jobId: string,
    filePath: string,
    originalname: string,
    fields: string,
    maxPages: number
  ) => {
    try {
      console.log(`[job ${jobId}] Starting PDF extraction: ${originalname}, maxPages: ${maxPages}`);

      const pages = await processPdf(
        filePath,
        fields.trim(),
        (progress) => updateJobProgress(jobId, progress),
        maxPages
      );

      const result: ExtractionResult = {
        filename: originalname,
        totalPages: pages.length,
        extractedAt: new Date().toISOString(),
        fields: parseFields(fields),
        pages,
        anomalies: computePageAnomalies(pages),
      };

      await storage.saveExtraction(result);
      completeJob(jobId, result);
      console.log(`[job ${jobId}] Extraction complete: ${pages.length} pages`);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error occurred";
      console.error(`[job ${jobId}] Extraction failed: ${errorMessage}`);
      failJob(jobId, errorMessage);
    } finally {
      // Clean up uploaded file
      try {
        fs.unlinkSync(filePath);
      } catch (e) {
        // Ignore cleanup errors
      }
    }
  };

  // PDF extraction endpoint: starts a background job and returns its ID immediately
  app.post("/api/extract", upload.single("pdf"), async (req, res) => {
    const file = req.file;
    const fields = req.body.fields;
    const maxPagesParam = req.body.maxPages;

    if (!file) {
      return res.status(400).json({ error: "No PDF file uploaded" });
    }

    if (!fields || typeof fields !== "string" || !fields.trim()) {
      // Clean up uploaded file
      fs.unlinkSync(file.path);
      return res.status(400).json({ error: "Please specify fields to extract" });
    }

    // Parse maxPages (0 or negative = all pages)
    const maxPages = maxPagesParam ? parseInt(maxPagesParam, 10) : 20;

    const job = createJob();
    updateJobProgress(job.id, {
      currentPage: 0,
      totalPages: 0,
      status: "converting",
      message: "Preparing PDF for analysis...",
    });

    // Fire and forget - job runs in background, client polls for status
    runExtractionJob(job.id, file.path, file.originalname, fields, maxPages);

    res.status(202).json({ jobId: job.id });
  });

  // --- Batched upload flow: overlap upload with conversion/extraction ---

  // Step 1: create the job (JSON, no file yet)
  app.post("/api/extract/start", (req, res) => {
    const { fields, filename, totalPages } = req.body ?? {};
    if (!fields || typeof fields !== "string" || !fields.trim()) {
      return res.status(400).json({ error: "Please specify fields to extract" });
    }
    const total = parseInt(totalPages, 10);
    if (!Number.isFinite(total) || total <= 0) {
      return res.status(400).json({ error: "totalPages is required" });
    }

    const job = createJob();
    batchJobs.set(job.id, {
      fields: fields.trim(),
      filename: typeof filename === "string" && filename ? filename : "document.pdf",
      totalPages: total,
      rotation: createRotationState(),
      results: [],
      completedPages: 0,
      batchPromises: [],
      receivedStartPages: new Set(),
      closed: false,
      failed: false,
      lastActivity: Date.now(),
    });
    updateJobProgress(job.id, {
      currentPage: 0,
      totalPages: total,
      status: "converting",
      message: "Receiving pages...",
    });
    res.status(201).json({ jobId: job.id });
  });

  // Step 2: receive a batch of pages (a sub-PDF) and process it in background
  app.post("/api/extract/:id/batch", upload.single("pdf"), (req, res) => {
    const ctx = batchJobs.get(req.params.id);
    const file = req.file;
    if (!ctx) {
      if (file) fs.unlinkSync(file.path);
      return res.status(404).json({ error: "Job not found" });
    }
    if (!file) {
      return res.status(400).json({ error: "No PDF batch uploaded" });
    }
    const startPage = parseInt(req.body.startPage, 10);
    if (!Number.isFinite(startPage) || startPage <= 0 || startPage > ctx.totalPages) {
      fs.unlinkSync(file.path);
      return res.status(400).json({ error: "startPage is required and must be within totalPages" });
    }
    if (ctx.closed) {
      fs.unlinkSync(file.path);
      return res.status(409).json({ error: "Job already finalized" });
    }
    if (ctx.receivedStartPages.has(startPage)) {
      fs.unlinkSync(file.path);
      return res.status(409).json({ error: `Duplicate batch for startPage ${startPage}` });
    }
    ctx.receivedStartPages.add(startPage);
    ctx.lastActivity = Date.now();

    const jobId = req.params.id;
    const work = (async () => {
      try {
        const images = await convertPdfToImages(file.path);
        const tempDir = images[0] ? path.dirname(images[0]) : "";
        try {
          const results = await processImages(
            images,
            startPage,
            ctx.fields,
            ctx.rotation,
            () => {
              ctx.completedPages++;
              updateJobProgress(jobId, {
                currentPage: ctx.completedPages,
                totalPages: ctx.totalPages,
                status: "extracting",
                message: `Extracted ${ctx.completedPages} of ${ctx.totalPages} pages...`,
              });
            }
          );
          ctx.results.push(...results);
        } finally {
          if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
        }
      } catch (error) {
        ctx.failed = true;
        const msg = error instanceof Error ? error.message : "Unknown error";
        console.error(`[job ${jobId}] Batch (page ${startPage}) failed: ${msg}`);
        failJob(jobId, msg);
        batchJobs.delete(jobId);
      } finally {
        try { fs.unlinkSync(file.path); } catch {}
      }
    })();
    ctx.batchPromises.push(work);

    // Respond immediately so the client can start uploading the next batch
    res.status(202).json({ ok: true });
  });

  // Step 3: all batches sent — finalize when processing completes
  app.post("/api/extract/:id/finish", (req, res) => {
    const ctx = batchJobs.get(req.params.id);
    if (!ctx) {
      return res.status(404).json({ error: "Job not found" });
    }
    if (ctx.closed) {
      return res.status(409).json({ error: "Job already finalized" });
    }
    const jobId = req.params.id;
    const expectedBatches = parseInt(req.body?.totalBatches, 10);
    if (Number.isFinite(expectedBatches) && expectedBatches !== ctx.batchPromises.length) {
      failJob(jobId, `Expected ${expectedBatches} batches but received ${ctx.batchPromises.length}`);
      batchJobs.delete(jobId);
      return res.status(400).json({ error: "Batch count mismatch" });
    }
    ctx.closed = true; // no more batches accepted

    (async () => {
      try {
        await Promise.all(ctx.batchPromises);
        if (ctx.failed) return;
        // Re-apply the pair guard across the full job: cheque/order pairs can
        // straddle a batch boundary, where per-batch application misses them.
        const pages = applyPairGuard(
          ctx.results.slice().sort((a, b) => a.page_number - b.page_number)
        );
        // Require exact coverage 1..totalPages: no gaps, no duplicates
        const seen = new Set(pages.map((p) => p.page_number));
        if (pages.length !== ctx.totalPages || seen.size !== pages.length) {
          throw new Error(
            `Incomplete extraction: got ${pages.length} pages (${seen.size} unique), expected ${ctx.totalPages}`
          );
        }
        const result: ExtractionResult = {
          filename: ctx.filename,
          totalPages: pages.length,
          extractedAt: new Date().toISOString(),
          fields: parseFields(ctx.fields),
          pages,
          anomalies: computePageAnomalies(pages),
        };
        await storage.saveExtraction(result);
        completeJob(jobId, result);
        console.log(`[job ${jobId}] Batched extraction complete: ${pages.length} pages`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown error";
        failJob(jobId, msg);
      } finally {
        batchJobs.delete(jobId);
      }
    })();

    res.json({ ok: true });
  });

  // Job status polling endpoint
  app.get("/api/jobs/:id", (req, res) => {
    const job = getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ error: "Job not found" });
    }
    res.json(job);
  });

  // Health check endpoint
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  return httpServer;
}
