import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Sparkles, FileText } from "lucide-react";

interface SchemaInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

const DEFAULT_ORDER_FIELDS = `num_client, code_avantage, nom_client, address, date, email, order_number, products, total_price, payment_method, shipping_address, page, type, bank_name, bank_services, branch_name, branch_code, branch_phone, account_number, beneficiary_name, beneficiary_address, check_number, amount, somme_en_toutes_lettres, montant_chiffres, montant_verifie, montant_concordance, montant_lettres_valeur, company_name, company_address, valid_until, date_anniversaire, portable, contact_phone, contact_hours, suivi_commande_phone, website, montant_articles, frais_envoi, service_rapide_option, return_policy, gift_offer`;

export function SchemaInput({ value, onChange, disabled }: SchemaInputProps) {
  const handleUseDefault = () => {
    onChange(DEFAULT_ORDER_FIELDS);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-5 w-5 text-primary" />
          <Label htmlFor="schema-input" className="text-lg font-medium">
            Define Extraction Fields
          </Label>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleUseDefault}
          disabled={disabled}
          data-testid="button-use-default-fields"
        >
          <FileText className="mr-2 h-4 w-4" />
          Use Order Form Template
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Enter the fields you want to extract, or use the template for order forms.
      </p>
      <Textarea
        id="schema-input"
        placeholder="num_client, code_avantage, address, date, products[{name, qty, price}], total_price"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className="min-h-24 resize-none font-mono text-sm"
        data-testid="input-schema"
      />
      <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
        <span className="rounded-md bg-muted px-2 py-1">Order form fields:</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">num_client</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">products[]</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">total_price</span>
        <span className="rounded-md bg-muted/50 px-2 py-1">address</span>
      </div>
    </div>
  );
}
