import { randomUUID } from "crypto";
import type { ExtractionJob, ProcessingProgress, ExtractionResult } from "@shared/schema";

// In-memory job store. Jobs are cleaned up 1 hour after completion.
const jobs = new Map<string, ExtractionJob>();
const JOB_TTL_MS = 60 * 60 * 1000;

export function createJob(): ExtractionJob {
  const job: ExtractionJob = {
    id: randomUUID(),
    status: "pending",
    progress: null,
    result: null,
    error: null,
    createdAt: new Date().toISOString(),
  };
  jobs.set(job.id, job);
  return job;
}

export function getJob(id: string): ExtractionJob | undefined {
  return jobs.get(id);
}

export function updateJobProgress(id: string, progress: ProcessingProgress): void {
  const job = jobs.get(id);
  if (job) {
    job.status = "processing";
    job.progress = progress;
  }
}

export function completeJob(id: string, result: ExtractionResult): void {
  const job = jobs.get(id);
  if (job) {
    job.status = "complete";
    job.result = result;
    job.progress = {
      currentPage: result.totalPages,
      totalPages: result.totalPages,
      status: "complete",
      message: "Extraction complete!",
    };
    scheduleCleanup(id);
  }
}

export function failJob(id: string, error: string): void {
  const job = jobs.get(id);
  if (job) {
    job.status = "error";
    job.error = error;
    job.progress = {
      currentPage: job.progress?.currentPage ?? 0,
      totalPages: job.progress?.totalPages ?? 0,
      status: "error",
      message: error,
    };
    scheduleCleanup(id);
  }
}

function scheduleCleanup(id: string): void {
  const timer = setTimeout(() => jobs.delete(id), JOB_TTL_MS);
  // Don't keep the process alive just for cleanup timers
  timer.unref?.();
}
