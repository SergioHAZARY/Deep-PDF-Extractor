---
name: Extraction quality vs speed
description: Measured effects of Gemini config on handwritten cheque amount reading; benchmark protocol.
---

- **Never set thinkingBudget 0 (or low) for handwritten cheque extraction.** Measured on 30-page reference PDF: thinkingBudget 0 → 12/15 sommes-en-lettres changed, 8 concordances flipped true→false; 512 → 8 diffs. Default (dynamic) thinking is required. **Why:** cursive French handwriting is exactly where reduced reasoning degrades, and errors look plausible (wrong amount, no visible failure).
- Safe speed levers (validated, no quality change): JPEG q85 instead of PNG at 72 DPI (~17x faster conversion, 3x smaller), temperature 0, responseMimeType application/json, rotations started upfront in parallel with AI calls, rotation concurrency 4, Gemini concurrency 8 with backoff retries.
- Run-to-run noise floor even at temperature 0: ~1-2 field diffs per 30 pages (dynamic thinking is nondeterministic). Judge regressions against that floor.
- Benchmark protocol lives in `scripts/benchmark-extraction.ts`: fixed reference PDF, field-by-field diff on somme_en_toutes_lettres / montant_chiffres / montant_concordance. Any diff above noise = regression, even if new text looks plausible.
