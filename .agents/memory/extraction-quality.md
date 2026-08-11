---
name: Extraction quality vs speed
description: Measured effects of Gemini config on handwritten cheque amount reading; benchmark protocol.
---

- **Never set thinkingBudget 0 (or low) for handwritten cheque extraction.** Measured on 30-page reference PDF: thinkingBudget 0 → 12/15 sommes-en-lettres changed, 8 concordances flipped true→false; 512 → 8 diffs. Default (dynamic) thinking is required. **Why:** cursive French handwriting is exactly where reduced reasoning degrades, and errors look plausible (wrong amount, no visible failure).
- Safe speed levers (validated, no quality change): JPEG q85 instead of PNG at 72 DPI (~17x faster conversion, 3x smaller), temperature 0, responseMimeType application/json, rotations started upfront in parallel with AI calls, rotation concurrency 4, Gemini concurrency 8 with backoff retries.
- Run-to-run noise floor even at temperature 0: ~1-2 field diffs per 30 pages (dynamic thinking is nondeterministic). Judge regressions against that floor.
- Gemini quota is PER-MINUTE, so no fixed concurrency is right at every batch size: 16 = 0 retries on 30 pages, but on 100 pages even 4 concurrent → 27 retries (8→67, 12→95, 16→140). Use the AIMD adaptive limiter (start 8, +1/10 clean successes, x0.6 on rate limit, bounds 3..16); measured best: fewest retries (14) and near-best total on 100 pages. GEMINI_CONCURRENCY env pins a fixed value for benchmarks.
- First-page latency is a first-class metric (user-perceived responsiveness); it is logged as `[timing] first page` alongside the silence decomposition (queueWait/rotationWait/api/retryWait).
- montant_verifie is reliably a plain JSON number on cheque pages (measured 100% over 11 runs / 140 cheque readings); amount/montant_chiffres stay literal transcriptions (e.g. "38€ 88c") by design — never normalize them.
- Cheque batches are NOT uniformly oriented (ref doc: only 60% majority) — any "skip OSD via majority" optimization must keep per-page OSD as fallback when majority <70%.
- Changing the requested field list changes amount readings well above the noise floor (10 diffs vs 1 noise on 30 pages) — treat any field-list change as a quality-affecting change requiring the benchmark.
- pdf-lib copyPages splitting is bit-identical downstream: pdftoppm renders of split vs original pages match SHA-256 exactly (verified 30/30).
- Cheque cross-check rule (client-validated need): on disagreement the amount IN WORDS is legally authoritative on French cheques — montant_verifie follows the words, box only when words unreadable, never 0 unless written. Fixed two real client errors (0.00 and 84.89 vs 24.89). Regression test: scripts/test-cheques.ts.
- Prompt wording is extremely sensitive: adding one clarifying parenthesis to the concordance line flipped a cheque reading deterministically (temp 0) and raised reference diffs 7x. Change ONE sentence at a time and re-run test-cheques + reference compare.
- Edge case documented: words without cents ("Soixante deux Euros" + box "62+98") → words-prevail rule returns 62, old rule returned 62.98; all such pages carry concordance=false so they are flagged for manual review either way.
- Benchmark protocol lives in `scripts/benchmark-extraction.ts`: fixed reference PDF, field-by-field diff on somme_en_toutes_lettres / montant_chiffres / montant_concordance. Any diff above noise = regression, even if new text looks plausible.
