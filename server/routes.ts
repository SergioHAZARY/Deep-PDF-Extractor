import type { Express } from "express";
import { createServer, type Server } from "http";
import multer from "multer";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { processPdf } from "./pdf-processor";
import { storage } from "./storage";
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
  // PDF extraction endpoint with SSE for progress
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

    // Parse maxPages (default to 20 for large PDFs to avoid timeout)
    const maxPages = maxPagesParam ? parseInt(maxPagesParam, 10) : 20;

    // Set up SSE
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const sendProgress = (progress: ProcessingProgress) => {
      res.write(`data: ${JSON.stringify({ type: "progress", progress })}\n\n`);
    };

    try {
      console.log(`Starting PDF extraction: ${file.originalname}, fields: ${fields}, maxPages: ${maxPages}`);
      
      // Process the PDF
      const pages = await processPdf(file.path, fields.trim(), sendProgress, maxPages);

      // Build the result - parse fields intelligently to handle nested definitions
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

      const result: ExtractionResult = {
        filename: file.originalname,
        totalPages: pages.length,
        extractedAt: new Date().toISOString(),
        fields: parseFields(fields),
        pages,
      };

      // Save to storage
      await storage.saveExtraction(result);

      // Send final result
      res.write(`data: ${JSON.stringify({ type: "result", result })}\n\n`);
      res.end();
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error occurred";
      
      res.write(
        `data: ${JSON.stringify({ type: "error", error: errorMessage })}\n\n`
      );
      res.end();
    } finally {
      // Clean up uploaded file
      try {
        fs.unlinkSync(file.path);
      } catch (e) {
        // Ignore cleanup errors
      }
    }
  });

  // Health check endpoint
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  return httpServer;
}
