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
import type { ExtractionResult, ProcessingProgress } from "@shared/schema";

export default function Home() {
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [fields, setFields] = useState("num_client, code_avantage, nom_client, address, date, email, order_number, products, total_price, payment_method, shipping_address, page, type, bank_name, bank_services, branch_name, branch_code, branch_phone, account_number, beneficiary_name, beneficiary_address, check_number, amount, somme_en_toutes_lettres, company_name, company_address, valid_until, date_anniversaire, portable, contact_phone, contact_hours, suivi_commande_phone, website, montant_articles, frais_envoi, service_rapide_option, return_policy, gift_offer");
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
      const formData = new FormData();
      formData.append("pdf", file);
      formData.append("fields", fields);
      formData.append("maxPages", maxPages === "all" ? "0" : maxPages);

      setProgress({
        currentPage: 0,
        totalPages: 0,
        status: "converting",
        message: "Preparing PDF for analysis...",
      });

      const response = await fetch("/api/extract", {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Failed to process PDF");
      }

      // Handle SSE streaming for progress with proper line buffering
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        const reader = response.body?.getReader();
        const decoder = new TextDecoder();
        let fullResult: ExtractionResult | null = null;
        let buffer = "";

        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            // Append new chunk to buffer
            buffer += decoder.decode(value, { stream: true });
            
            // Process complete lines from buffer
            const lines = buffer.split("\n");
            // Keep the last potentially incomplete line in buffer
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (line.startsWith("data: ")) {
                try {
                  const data = JSON.parse(line.slice(6));
                  if (data.type === "progress") {
                    setProgress(data.progress);
                  } else if (data.type === "result") {
                    fullResult = data.result;
                    setProgress({
                      currentPage: data.result.totalPages,
                      totalPages: data.result.totalPages,
                      status: "complete",
                      message: "Extraction complete!",
                    });
                  } else if (data.type === "error") {
                    throw new Error(data.error);
                  }
                } catch (e) {
                  // JSON parse error - this shouldn't happen with proper buffering
                  console.warn("SSE parse error:", e);
                }
              }
            }
          }
          
          // Process any remaining data in buffer
          if (buffer.startsWith("data: ")) {
            try {
              const data = JSON.parse(buffer.slice(6));
              if (data.type === "result") {
                fullResult = data.result;
              }
            } catch (e) {
              // Ignore parse errors for final chunk
            }
          }
        }

        if (!fullResult) {
          throw new Error("No result received");
        }
        return fullResult;
      }

      return response.json();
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
                      <SelectItem value="all">All pages (may timeout on large PDFs)</SelectItem>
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
