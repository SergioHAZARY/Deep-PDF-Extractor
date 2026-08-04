import type { Express } from "express";
import { createServer, type Server } from "http";
import multer from "multer";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { processPdf } from "./pdf-processor";
import { storage } from "./storage";
import { createJob, getJob, updateJobProgress, completeJob, failJob } from "./jobs";
import type { ExtractionResult, ProcessingProgress } from "@shared/schema";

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
