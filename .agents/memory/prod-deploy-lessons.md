---
name: Prod bundling & deploy limits
description: Lessons about production builds and deployment constraints for this PDF-extraction app.
---

- ESM-only packages (e.g. p-limit) fail at runtime when the server is bundled to CommonJS ("(0, X.default) is not a function"). **Why:** esbuild CJS output can't interop with ESM-only default exports. **How to apply:** prefer small inline utilities or CJS-compatible deps for server code; always smoke-test `node dist/index.cjs` after adding server deps.
- Published (deployed) apps cut long HTTP requests (~5 min). Large PDFs (60+ pages) fail in production even though dev works. **How to apply:** long jobs need background processing + polling, not one long SSE/HTTP request.
- Any CLI the server shells out to (tesseract, imagemagick/`magick`, poppler's pdftoppm/pdfinfo) must be declared explicitly as Nix system dependencies — dev environment exposes extras that the deployment image may not include.
- Tesseract `--psm 0` OSD gives "Rotate: N" (clockwise degrees to fix orientation); rotate with `magick in -rotate N out`. Keep OSD/rotation on a low-concurrency limiter (≤2) separate from API-call concurrency — it's CPU-heavy.
