import { z } from "zod";

// PDF Extraction types
export const extractionRequestSchema = z.object({
  fields: z.string().min(1, "Please enter at least one field to extract"),
});

export type ExtractionRequest = z.infer<typeof extractionRequestSchema>;

export interface PageResult {
  page_number: number;
  [key: string]: unknown;
  error?: string;
}

export interface ExtractionResult {
  filename: string;
  totalPages: number;
  extractedAt: string;
  fields: string[];
  pages: PageResult[];
}

export interface ProcessingProgress {
  currentPage: number;
  totalPages: number;
  status: 'uploading' | 'converting' | 'analyzing' | 'extracting' | 'complete' | 'error';
  message: string;
}

export type JobStatus = "pending" | "processing" | "complete" | "error";

export interface ExtractionJob {
  id: string;
  status: JobStatus;
  progress: ProcessingProgress | null;
  result: ExtractionResult | null;
  error: string | null;
  createdAt: string;
}

// Keep user types for compatibility
export interface User {
  id: string;
  username: string;
  password: string;
}

export interface InsertUser {
  username: string;
  password: string;
}
