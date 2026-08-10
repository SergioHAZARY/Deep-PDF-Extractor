import { Progress } from "@/components/ui/progress";
import { FileText, Scan, Database, CheckCircle, AlertCircle, Loader2, UploadCloud } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ProcessingProgress } from "@shared/schema";

interface ProgressIndicatorProps {
  progress: ProcessingProgress;
}

const statusConfig = {
  uploading: {
    icon: UploadCloud,
    label: "Envoi du fichier",
    color: "text-sky-500",
  },
  converting: {
    icon: FileText,
    label: "Converting PDF",
    color: "text-blue-500",
  },
  analyzing: {
    icon: Scan,
    label: "Analyzing Pages",
    color: "text-purple-500",
  },
  extracting: {
    icon: Database,
    label: "Extracting Data",
    color: "text-amber-500",
  },
  complete: {
    icon: CheckCircle,
    label: "Complete",
    color: "text-green-500",
  },
  error: {
    icon: AlertCircle,
    label: "Error",
    color: "text-destructive",
  },
};

export function ProgressIndicator({ progress }: ProgressIndicatorProps) {
  const config = statusConfig[progress.status];
  const Icon = config.icon;
  const percentage =
    progress.totalPages > 0
      ? Math.round((progress.currentPage / progress.totalPages) * 100)
      : 0;

  return (
    <div className="space-y-4 rounded-lg border bg-card p-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          {progress.status === "complete" || progress.status === "error" ? (
            <Icon className={cn("h-6 w-6", config.color)} />
          ) : (
            <Loader2 className={cn("h-6 w-6 animate-spin", config.color)} />
          )}
          <div>
            <p className="font-medium">{config.label}</p>
            <p className="text-sm text-muted-foreground">{progress.message}</p>
          </div>
        </div>
        {progress.totalPages > 0 && progress.status !== "complete" && progress.status !== "uploading" && (
          <span className="text-sm font-medium text-muted-foreground" data-testid="text-page-progress">
            Page {progress.currentPage} of {progress.totalPages}
          </span>
        )}
      </div>

      {progress.status !== "error" && progress.status !== "complete" && (
        <Progress value={percentage} className="h-2" data-testid="progress-bar" />
      )}

      {/* Step indicators */}
      <div className="flex items-center justify-between text-xs">
        <StepIndicator
          label="Envoi"
          active={progress.status === "uploading"}
          complete={["converting", "analyzing", "extracting", "complete"].includes(progress.status)}
        />
        <div className="flex-1 border-t border-dashed border-muted-foreground/30 mx-2" />
        <StepIndicator
          label="Convert"
          active={progress.status === "converting"}
          complete={["analyzing", "extracting", "complete"].includes(progress.status)}
        />
        <div className="flex-1 border-t border-dashed border-muted-foreground/30 mx-2" />
        <StepIndicator
          label="Analyze"
          active={progress.status === "analyzing"}
          complete={["extracting", "complete"].includes(progress.status)}
        />
        <div className="flex-1 border-t border-dashed border-muted-foreground/30 mx-2" />
        <StepIndicator
          label="Extract"
          active={progress.status === "extracting"}
          complete={progress.status === "complete"}
        />
      </div>
    </div>
  );
}

function StepIndicator({
  label,
  active,
  complete,
}: {
  label: string;
  active: boolean;
  complete: boolean;
}) {
  return (
    <div className="flex flex-col items-center gap-1">
      <div
        className={cn(
          "flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium transition-colors",
          complete
            ? "bg-green-500 text-white"
            : active
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground"
        )}
      >
        {complete ? <CheckCircle className="h-4 w-4" /> : null}
      </div>
      <span
        className={cn(
          "font-medium",
          complete || active ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {label}
      </span>
    </div>
  );
}
