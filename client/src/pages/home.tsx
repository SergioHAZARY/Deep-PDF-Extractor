import { useState, useCallback } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UploadZone } from "@/components/upload-zone";
import { SchemaInput } from "@/components/schema-input";
import { ProgressIndicator } from "@/components/progress-indicator";
import { JsonViewer } from "@/components/json-viewer";
import { ThemeToggle } from "@/components/theme-toggle";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Sparkles, FileText, Brain, Download } from "lucide-react";
import type { ExtractionResult, ProcessingProgress, ExtractionJob } from "@shared/schema";
import { PDFDocument } from "pdf-lib";

// Pages per upload batch: the server starts converting/extracting batch 1
// while batch 2 is still uploading, so upload and processing overlap.
const UPLOAD_BATCH_PAGES = 20;

const formatMo = (bytes: number) =>
  (bytes / (1024 * 1024)).toFixed(1).replace(".", ",");

/** Upload with real progress (fetch does not expose upload progress). */
function xhrUpload(
  url: string,
  formData: FormData,
  onProgress?: (loaded: number) => void
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded);
    };
    xhr.onload = () => {
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(xhr.responseText || "{}");
      } catch {
        // non-JSON response
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(json);
      } else {
        reject(new Error((json.error as string) || `Upload failed (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.send(formData);
  });
}

/**
 * Split the PDF in the browser into batches of pages, WITHOUT re-encoding:
 * pdf-lib copyPages copies page objects as-is, so scanned images stay
 * strictly identical. Returns null if anything goes wrong (caller falls
 * back to uploading the whole file).
 */
async function splitPdfIntoBatches(
  file: File,
  pagesWanted: number
): Promise<{ batches: Blob[]; totalPages: number } | null> {
  try {
    const bytes = await file.arrayBuffer();
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const pageCount = src.getPageCount();
    const limit = Math.min(pagesWanted, pageCount);
    const batches: Blob[] = [];
    for (let start = 0; start < limit; start += UPLOAD_BATCH_PAGES) {
      const end = Math.min(start + UPLOAD_BATCH_PAGES, limit);
      const doc = await PDFDocument.create();
      const indices = Array.from({ length: end - start }, (_, i) => start + i);
      const pages = await doc.copyPages(src, indices);
      pages.forEach((p) => doc.addPage(p));
      const saved = await doc.save();
      batches.push(new Blob([new Uint8Array(saved)], { type: "application/pdf" }));
    }
    return batches.length > 0 ? { batches, totalPages: limit } : null;
  } catch (e) {
    console.warn("Client-side PDF split failed, falling back to full upload:", e);
    return null;
  }
}

export default function Home() {
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [fields, setFields] = useState("num_client, code_avantage, nom_client, address, date, email, order_number, products, total_price, payment_method, shipping_address, page, type, bank_name, bank_services, branch_name, branch_code, branch_phone, account_number, beneficiary_name, beneficiary_address, check_number, amount, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur, company_name, company_address, valid_until, date_anniversaire, portable, contact_phone, contact_hours, suivi_commande_phone, website, montant_articles, frais_envoi, service_rapide_option, return_policy, gift_offer");
  const [maxPages, setMaxPages] = useState<string>("40");
  const [result, setResult] = useState<ExtractionResult | null>(null);
  const [progress, setProgress] = useState<ProcessingProgress | null>(null);

  const extractMutation = useMutation({
    mutationFn: async ({
      file,
      fields,
      maxPages,
    }: {
      file: File;
      fields: string;
      maxPages: string;
    }): Promise<ExtractionResult> => {
      const pagesWanted = maxPages === "all" ? Number.MAX_SAFE_INTEGER : parseInt(maxPages, 10);

      const setUploadProgress = (sentBytes: number, totalBytes: number) => {
        setProgress({
          currentPage: 0,
          totalPages: 0,
          status: "uploading",
          message: `Envoi du fichier — ${formatMo(sentBytes)} Mo sur ${formatMo(totalBytes)}`,
        });
      };

      setUploadProgress(0, file.size);

      // Preferred path: split in the browser and overlap upload with processing.
      // Only the requested pages are sent (a few MB instead of the whole file).
      let jobId: string | undefined;
      const split = await splitPdfIntoBatches(file, pagesWanted);

      if (split) {
        const { batches, totalPages } = split;
        try {
          const startRes = await fetch("/api/extract/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fields, filename: file.name, totalPages }),
          });
          if (!startRes.ok) throw new Error("Failed to start job");
          jobId = (await startRes.json()).jobId;

          const totalBytes = batches.reduce((sum, b) => sum + b.size, 0);
          let sentBytes = 0;
          for (let i = 0; i < batches.length; i++) {
            const fd = new FormData();
            fd.append("pdf", batches[i], `batch-${i + 1}.pdf`);
            fd.append("startPage", String(i * UPLOAD_BATCH_PAGES + 1));
            await xhrUpload(`/api/extract/${jobId}/batch`, fd, (loaded) =>
              setUploadProgress(sentBytes + loaded, totalBytes)
            );
            sentBytes += batches[i].size;
          }
          const finishRes = await fetch(`/api/extract/${jobId}/finish`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ totalBatches: batches.length }),
          });
          if (!finishRes.ok) throw new Error("Failed to finalize job");
        } catch (e) {
          console.warn("Batched upload failed, falling back to full upload:", e);
          jobId = undefined;
        }
      }

      // Fallback: upload the whole PDF in one request (legacy path),
      // still with a real upload progress bar.
      if (!jobId) {
        const formData = new FormData();
        formData.append("pdf", file);
        formData.append("fields", fields);
        formData.append("maxPages", maxPages === "all" ? "0" : maxPages);
        const json = await xhrUpload("/api/extract", formData, (loaded) =>
          setUploadProgress(loaded, file.size)
        );
        jobId = json.jobId as string | undefined;
      }

      if (!jobId) {
        throw new Error("No job ID received");
      }

      // Poll the job status until it completes or fails
      const POLL_INTERVAL_MS = 2000;
      let notFoundCount = 0;

      while (true) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

        let job: ExtractionJob;
        try {
          const jobResponse = await fetch(`/api/jobs/${jobId}`);
          if (jobResponse.status === 404) {
            // Tolerate a few 404s (e.g. transient proxy issues), then give up
            notFoundCount++;
            if (notFoundCount >= 3) {
              throw new Error("Job not found - it may have expired");
            }
            continue;
          }
          if (!jobResponse.ok) {
            // Transient server/network error - keep polling
            continue;
          }
          notFoundCount = 0;
          job = await jobResponse.json();
        } catch (e) {
          if (e instanceof Error && e.message.includes("expired")) throw e;
          // Network hiccup - keep polling
          continue;
        }

        if (job.progress) {
          setProgress(job.progress);
        }

        if (job.status === "complete" && job.result) {
          return job.result;
        }

        if (job.status === "error") {
          throw new Error(job.error || "Extraction failed");
        }
      }
    },
    onSuccess: (data) => {
      setResult(data);
      toast({
        title: "Extraction Complete",
        description: `Successfully extracted data from ${data.totalPages} pages.`,
      });
    },
    onError: (error: Error) => {
      setProgress({
        currentPage: 0,
        totalPages: 0,
        status: "error",
        message: error.message,
      });
      toast({
        title: "Extraction Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleProcess = useCallback(() => {
    if (!file) {
      toast({
        title: "No file selected",
        description: "Please upload a PDF file first.",
        variant: "destructive",
      });
      return;
    }

    if (!fields.trim()) {
      toast({
        title: "No fields specified",
        description: "Please enter the fields you want to extract.",
        variant: "destructive",
      });
      return;
    }

    setResult(null);
    extractMutation.mutate({ file, fields, maxPages });
  }, [file, fields, maxPages, extractMutation, toast]);

  const isProcessing = extractMutation.isPending;
  const canProcess = file && fields.trim() && !isProcessing;

  return (
    <div className="min-h-screen bg-background">
      {/* Header */}
      <header className="sticky top-0 z-50 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary">
              <Brain className="h-5 w-5 text-primary-foreground" />
            </div>
            <div>
              <h1 className="text-lg font-semibold">AI PDF Extractor</h1>
              <p className="text-xs text-muted-foreground">Deep document analysis</p>
            </div>
          </div>
          <ThemeToggle />
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-6xl px-6 py-12">
        <div className="space-y-8">
          {/* Hero Section */}
          <div className="text-center">
            <h2 className="text-3xl font-semibold tracking-tight">
              Extract Data from PDFs with AI
            </h2>
            <p className="mx-auto mt-3 max-w-2xl text-muted-foreground">
              Upload multi-page PDFs including order forms, invoices, and checks.
              Our AI reads handwritten text and extracts structured data page by page.
            </p>
          </div>

          {/* Features */}
          <div className="grid gap-4 sm:grid-cols-3">
            <FeatureCard
              icon={<FileText className="h-5 w-5" />}
              title="Multi-Page Support"
              description="Process entire documents with page-by-page extraction"
            />
            <FeatureCard
              icon={<Sparkles className="h-5 w-5" />}
              title="Handwriting Recognition"
              description="AI reads handwritten text from forms and checks"
            />
            <FeatureCard
              icon={<Download className="h-5 w-5" />}
              title="JSON Export"
              description="Download structured data for easy integration"
            />
          </div>

          {/* Upload Section */}
          <Card>
            <CardContent className="space-y-6 p-8">
              <UploadZone
                file={file}
                onFileSelect={setFile}
                disabled={isProcessing}
              />

              <SchemaInput
                value={fields}
                onChange={setFields}
                disabled={isProcessing}
              />

              <div className="flex flex-wrap items-end gap-4">
                <div className="space-y-2">
                  <Label htmlFor="maxPages" className="text-sm font-medium">
                    Pages to process
                  </Label>
                  <Select
                    value={maxPages}
                    onValueChange={setMaxPages}
                    disabled={isProcessing}
                  >
                    <SelectTrigger
                      id="maxPages"
                      className="w-[180px]"
                      data-testid="select-max-pages"
                    >
                      <SelectValue placeholder="Select pages" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="10">First 10 pages</SelectItem>
                      <SelectItem value="20">First 20 pages</SelectItem>
                      <SelectItem value="30">First 30 pages</SelectItem>
                      <SelectItem value="40">First 40 pages (recommended)</SelectItem>
                      <SelectItem value="60">First 60 pages</SelectItem>
                      <SelectItem value="all">All pages</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <Button
                size="lg"
                className="w-full sm:w-auto px-12"
                onClick={handleProcess}
                disabled={!canProcess}
                data-testid="button-extract"
              >
                {isProcessing ? (
                  <>
                    <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    <Sparkles className="mr-2 h-5 w-5" />
                    Extract Data
                  </>
                )}
              </Button>
              </div>
            </CardContent>
          </Card>

          {/* Progress */}
          {progress && isProcessing && (
            <ProgressIndicator progress={progress} />
          )}

          {/* Results */}
          {result && !isProcessing && <JsonViewer result={result} />}

          {/* Empty State */}
          {!result && !isProcessing && !progress && (
            <div className="rounded-lg border-2 border-dashed border-muted-foreground/25 p-12 text-center">
              <FileText className="mx-auto h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-medium text-muted-foreground">
                No extraction results yet
              </h3>
              <p className="mt-2 text-sm text-muted-foreground/75">
                Upload a PDF and specify fields to extract to see results here.
              </p>
            </div>
          )}
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t py-6 text-center text-sm text-muted-foreground">
        <p>Powered by Google Gemini AI for intelligent document analysis</p>
      </footer>
    </div>
  );
}

function FeatureCard({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex h-10 w-10 items-center justify-center rounded-md bg-primary/10 text-primary">
        {icon}
      </div>
      <h3 className="mt-3 font-medium">{title}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
    </div>
  );
}
