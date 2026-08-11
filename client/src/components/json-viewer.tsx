import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Copy, Download, Check, FileText, ChevronDown, AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ExtractionResult, PageResult, PageAnomaly } from "@shared/schema";

interface JsonViewerProps {
  result: ExtractionResult;
}

export function JsonViewer({ result }: JsonViewerProps) {
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"json" | "pages">("pages");
  const [showOnlyMismatches, setShowOnlyMismatches] = useState(false);

  const mismatchCount = result.pages.filter(hasAmountMismatch).length;
  const anomalies = result.anomalies ?? [];

  const copyToClipboard = async () => {
    await navigator.clipboard.writeText(JSON.stringify(result, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const downloadJson = () => {
    const timestamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "_");
    const filename = `extracted_data_${timestamp}.json`;
    const blob = new Blob([JSON.stringify(result, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadCsv = () => {
    const timestamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "_");
    const filename = `extracted_data_${timestamp}.csv`;
    const blob = new Blob(["\uFEFF" + buildCsv(result.pages, anomalies)], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4 rounded-lg border bg-card">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b p-4">
        <div className="flex items-center gap-3">
          <h3 className="text-xl font-semibold">Extracted Data</h3>
          <Badge variant="secondary" data-testid="badge-page-count">
            {result.totalPages} {result.totalPages === 1 ? "page" : "pages"}
          </Badge>
          {anomalies.length > 0 && (
            <Badge
              variant="destructive"
              className="gap-1"
              data-testid="badge-anomaly-count"
              title={anomalies.map((a) => `p.${a.page_number} : ${a.raison}`).join("\n")}
            >
              <AlertTriangle className="h-3 w-3" />
              {anomalies.length} {anomalies.length === 1 ? "page incomplète" : "pages incomplètes"} (p.{" "}
              {anomalies.map((a) => a.page_number).join(", ")})
            </Badge>
          )}
          {mismatchCount > 0 && (
            <Badge
              variant="destructive"
              className="cursor-pointer gap-1"
              onClick={() => setShowOnlyMismatches((v) => !v)}
              data-testid="badge-mismatch-count"
              title={
                showOnlyMismatches
                  ? "Afficher toutes les pages"
                  : "Afficher uniquement les pages à vérifier"
              }
            >
              <AlertTriangle className="h-3 w-3" />
              {mismatchCount} {mismatchCount === 1 ? "montant à vérifier" : "montants à vérifier"}
              {showOnlyMismatches ? " ✕" : ""}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-md border">
            <Button
              variant={viewMode === "pages" ? "secondary" : "ghost"}
              size="sm"
              className="rounded-r-none"
              onClick={() => setViewMode("pages")}
              data-testid="button-view-pages"
            >
              Pages
            </Button>
            <Button
              variant={viewMode === "json" ? "secondary" : "ghost"}
              size="sm"
              className="rounded-l-none"
              onClick={() => setViewMode("json")}
              data-testid="button-view-json"
            >
              JSON
            </Button>
          </div>
          <Button variant="outline" size="sm" onClick={copyToClipboard} data-testid="button-copy">
            {copied ? (
              <Check className="mr-2 h-4 w-4 text-green-500" />
            ) : (
              <Copy className="mr-2 h-4 w-4" />
            )}
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button variant="outline" size="sm" onClick={downloadCsv} data-testid="button-download-csv">
            <Download className="mr-2 h-4 w-4" />
            Download CSV
          </Button>
          <Button size="sm" onClick={downloadJson} data-testid="button-download">
            <Download className="mr-2 h-4 w-4" />
            Download JSON
          </Button>
        </div>
      </div>

      {/* Content */}
      <div className="p-4 pt-0">
        {viewMode === "json" ? (
          <div className="relative">
            <pre
              className="max-h-96 overflow-auto rounded-lg bg-slate-900 p-4 text-sm text-slate-50"
              data-testid="json-output"
            >
              <code>{JSON.stringify(result, null, 2)}</code>
            </pre>
          </div>
        ) : (
          <Accordion type="multiple" defaultValue={["page-1"]} className="space-y-2">
            {result.pages
              .map((page, index) => ({ page, index }))
              .filter(({ page }) => !showOnlyMismatches || hasAmountMismatch(page))
              .map(({ page, index }) => (
                <PageAccordionItem key={index} page={page} index={index} />
              ))}
          </Accordion>
        )}
      </div>

      {/* Footer */}
      <div className="border-t p-4 text-sm text-muted-foreground">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>Extracted from: {result.filename}</span>
          <span>Extracted at: {new Date(result.extractedAt).toLocaleString()}</span>
        </div>
      </div>
    </div>
  );
}

function PageAccordionItem({
  page,
  index,
}: {
  page: PageResult;
  index: number;
}) {
  const hasError = !!page.error;
  const amountMismatch = hasAmountMismatch(page);
  const fields = Object.entries(page).filter(
    ([key]) => key !== "page_number" && key !== "error"
  );

  return (
    <AccordionItem
      value={`page-${index + 1}`}
      className={cn(
        "rounded-lg border px-4",
        hasError && "border-destructive/50 bg-destructive/5"
      )}
      data-testid={`accordion-page-${index + 1}`}
    >
      <AccordionTrigger className="py-3 hover:no-underline">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-muted">
            <FileText className="h-4 w-4" />
          </div>
          <span className="font-medium">Page {page.page_number}</span>
          {hasError && (
            <Badge variant="destructive" className="text-xs">
              Error
            </Badge>
          )}
          {!hasError && amountMismatch && (
            <Badge
              variant="destructive"
              className="gap-1 text-xs"
              data-testid={`badge-mismatch-page-${page.page_number}`}
            >
              <AlertTriangle className="h-3 w-3" />
              Montant à vérifier
            </Badge>
          )}
          {!hasError && (
            <Badge variant="secondary" className="text-xs">
              {fields.length} fields
            </Badge>
          )}
        </div>
      </AccordionTrigger>
      <AccordionContent>
        {hasError ? (
          <div className="py-2 text-sm text-destructive">{page.error}</div>
        ) : (
          <div className="space-y-3 py-2">
            {fields.map(([key, value]) => (
              <div
                key={key}
                className="flex flex-col gap-1 rounded-md bg-muted/50 p-3"
              >
                <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {key.replace(/_/g, " ")}
                </span>
                <span className="text-sm" data-testid={`field-${key}`}>
                  {formatValue(value)}
                </span>
              </div>
            ))}
          </div>
        )}
      </AccordionContent>
    </AccordionItem>
  );
}

function hasAmountMismatch(page: PageResult): boolean {
  const value = (page as Record<string, unknown>)["montant_concordance"];
  return value === false || value === "false";
}

function csvCell(value: unknown): string {
  let s: string;
  if (value === null || value === undefined) {
    s = "";
  } else if (Array.isArray(value) || typeof value === "object") {
    s = JSON.stringify(value);
  } else {
    s = String(value);
  }
  if (/[",;\n\r]/.test(s)) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function buildCsv(pages: PageResult[], anomalies: PageAnomaly[] = []): string {
  // Structural alerts travel with the data: a page that produced nothing or
  // lost its cheque/order pair must be visible in the CSV, not silently blank.
  const alertByPage = new Map(anomalies.map((a) => [a.page_number, a.raison]));
  if (alertByPage.size > 0) {
    pages = pages.map((p) => ({ ...p, alerte_controle: alertByPage.get(p.page_number) ?? "" }));
  }
  // Collect all field names across pages, keeping first-seen order,
  // with page_number first and error last
  const keys: string[] = [];
  for (const page of pages) {
    for (const key of Object.keys(page)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  const ordered = [
    "page_number",
    ...keys.filter((k) => k !== "page_number" && k !== "error"),
    ...(keys.includes("error") ? ["error"] : []),
  ];

  const lines = [ordered.map(csvCell).join(";")];
  for (const page of pages) {
    lines.push(ordered.map((k) => csvCell((page as Record<string, unknown>)[k])).join(";"));
  }
  return lines.join("\r\n");
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (Array.isArray(value)) {
    return value.map((v) => formatValue(v)).join(", ");
  }
  if (typeof value === "object") {
    return JSON.stringify(value, null, 2);
  }
  return String(value);
}
