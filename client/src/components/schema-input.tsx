import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Sparkles } from "lucide-react";

interface SchemaInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export function SchemaInput({ value, onChange, disabled }: SchemaInputProps) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Sparkles className="h-5 w-5 text-primary" />
        <Label htmlFor="schema-input" className="text-lg font-medium">
          Define Extraction Fields
        </Label>
      </div>
      <p className="text-sm text-muted-foreground">
        Enter the fields you want to extract from the PDF, separated by commas.
        The AI will look for these specific data points on each page.
      </p>
      <Textarea
        id="schema-input"
        placeholder="Client Name, Order Number, Total Price, Product List, Date, Address, Notes"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className="min-h-32 resize-none font-mono text-sm"
        data-testid="input-schema"
      />
      <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
        <span className="rounded-md bg-muted px-2 py-1">Example fields:</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">Customer ID</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">Invoice Total</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">Product Names</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">Check Amount</span>
      </div>
    </div>
  );
}
