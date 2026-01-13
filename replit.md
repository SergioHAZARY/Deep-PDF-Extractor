# AI Deep PDF Data Extractor

A web application that allows users to upload multi-page PDFs (order forms, checks, invoices) and uses Google Gemini AI to extract structured data including handwritten text.

## Overview

This application provides intelligent document analysis with:
- PDF to image conversion for accurate text/handwriting recognition
- User-defined extraction fields via a simple schema input
- Page-by-page AI analysis with real-time progress streaming
- JSON export with per-page data organization

## Tech Stack

- **Frontend**: React + TypeScript, TailwindCSS, shadcn/ui components
- **Backend**: Express.js, TypeScript
- **AI**: Google Gemini 2.5 Flash via Replit AI Integrations
- **PDF Processing**: poppler-utils (pdftoppm) for PDF to image conversion

## Project Structure

```
├── client/src/
│   ├── components/
│   │   ├── upload-zone.tsx      # Drag-and-drop PDF upload
│   │   ├── schema-input.tsx     # Field definition textarea
│   │   ├── progress-indicator.tsx # Multi-step progress display
│   │   ├── json-viewer.tsx      # Results with accordion + JSON views
│   │   └── theme-toggle.tsx     # Dark/light mode toggle
│   ├── pages/
│   │   └── home.tsx             # Main application page
│   └── App.tsx                  # Router and providers
├── server/
│   ├── routes.ts                # API endpoints
│   ├── pdf-processor.ts         # PDF conversion + AI extraction logic
│   └── storage.ts               # In-memory storage for results
└── shared/
    └── schema.ts                # TypeScript types and Zod schemas
```

## API Endpoints

- `POST /api/extract` - Upload PDF and extract data (SSE streaming for progress)
- `GET /api/health` - Health check endpoint

## User Flow

1. Upload a PDF file via drag-and-drop or file picker
2. Enter comma-separated fields to extract (e.g., "Client Name, Total Price, Date")
3. Click "Extract Data" to start processing
4. View real-time progress as each page is analyzed
5. Browse results per-page or as raw JSON
6. Download the extracted data as a JSON file

## Development

```bash
npm run dev        # Start development server
npm run build      # Build for production
```

## Environment Variables

The following are automatically configured by Replit AI Integrations:
- `AI_INTEGRATIONS_GEMINI_API_KEY` - Gemini API key
- `AI_INTEGRATIONS_GEMINI_BASE_URL` - Gemini API base URL

## Recent Changes

- **2026-01-13**: Initial implementation with PDF upload, AI extraction, SSE progress streaming, and dark mode support
