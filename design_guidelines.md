# AI Deep PDF Data Extractor - Design Guidelines

## Design Approach
**Selected Framework:** Modern utility application inspired by Linear's clarity + Dropbox's file handling patterns + Stripe Dashboard's data display
**Rationale:** Document processing tools require clean workflows, clear status feedback, and efficient data presentation without visual distraction.

---

## Core Design Elements

### Typography
- **Primary Font:** Inter (Google Fonts)
- **Hierarchy:**
  - Page titles: text-3xl font-semibold (30px)
  - Section headers: text-xl font-medium (20px)
  - Body/labels: text-base (16px)
  - Code/JSON: JetBrains Mono, text-sm (14px)
  - Helper text: text-sm text-gray-600 (14px)

### Layout System
**Spacing Primitives:** Tailwind units of 2, 4, 6, 8, 12
- Component padding: p-6 or p-8
- Section gaps: space-y-6 or space-y-8
- Form field spacing: space-y-4
- Button padding: px-6 py-3

**Container Strategy:**
- Main content: max-w-6xl mx-auto px-6
- Narrow forms: max-w-2xl
- JSON output: Full-width with max-w-5xl

---

## Component Library

### 1. Application Shell
- **Header:** Fixed top bar, h-16, with app logo/name left, potential user menu right
- **Main Container:** Single column, centered, generous top padding (pt-12)

### 2. Upload Zone
- **Design:** Large dropzone (min-h-64), dashed border-2, rounded-xl
- **States:** Default (border-gray-300), Hover (border-blue-500), Active drag (bg-blue-50)
- **Content:** Center-aligned icon (document icon, size-12), "Drop PDF here or click to browse" text below
- **Supported formats display:** Below zone, text-sm with file type icons

### 3. Schema Input Section
- **Layout:** Card-style container with p-8, rounded-lg, border
- **Label:** "Define Extraction Fields" with helper text explaining format
- **Textarea:** 
  - min-h-32, rounded-md, border focus:ring-2 focus:ring-blue-500
  - Placeholder: "Enter fields (e.g., Client Name, Total Price, Date, Product List)"
  - Monospace font for technical feel

### 4. Process Button
- **Primary CTA:** Large button, w-full sm:w-auto px-12 py-4
- **Text:** "Extract Data" with processing icon
- **Loading State:** Disabled with spinner, "Processing PDF..."

### 5. Results Display

**Progress Indicator (during processing):**
- Multi-step progress bar showing: "Converting PDF → Analyzing Pages → Extracting Data"
- Current page indicator: "Processing page 2 of 5"

**JSON Output Card:**
- **Container:** Full-width, rounded-lg, border, mt-12
- **Header bar:** Flex row with "Extracted Data" title, page count badge, Download JSON button (right-aligned)
- **Code Display:**
  - Pre-formatted JSON with syntax highlighting (use highlight.js or Prism.js)
  - Dark code background (bg-gray-900), rounded inner container
  - Line numbers on left
  - Max height with scroll (max-h-96 overflow-auto)
  - Copy to clipboard button (top-right of code block)

**Per-Page Results:**
- Accordion/tabs showing individual page data
- Each page: "Page 1" header with expand/collapse
- Field-value pairs in clean table or definition list format

### 6. Error/Empty States
- **No file uploaded:** Gentle illustration/icon with "Upload a PDF to begin" message
- **Processing error:** Alert box (rounded, bg-red-50, border-red-200) with error message and retry option
- **No data found:** Info box explaining no extractable data on specific page

---

## Interaction Patterns

### File Upload Flow
1. User sees large, inviting dropzone on page load
2. Drag-and-drop or click triggers file selection
3. Immediate file preview card appears (filename, size, page count if detectable)
4. Schema input becomes active/highlighted
5. Process button becomes enabled

### Processing Feedback
- Button transforms to loading state
- Progress bar appears below
- Page-by-page counter updates in real-time
- Success animation on completion (subtle checkmark)

### Data Interaction
- Click any field value to highlight/copy
- Hover on JSON keys shows tooltips with field descriptions
- Download button saves with timestamp filename: `extracted_data_YYYY-MM-DD_HHmmss.json`

---

## Visual Enhancements

### Micro-interactions
- Smooth transitions on all interactive elements (transition-all duration-200)
- Button scale on hover (hover:scale-105 for secondary actions)
- Card lift effect on hover for clickable sections (hover:shadow-lg)

### Icons
**Library:** Heroicons (outline for UI, solid for filled states)
- Document icon for upload zone
- Sparkles/magic wand for AI processing
- Download for JSON export
- Check circle for success states
- Exclamation for errors

---

## Images Section
**No hero image required** - this is a utility application focused on workflow efficiency. The upload dropzone serves as the visual entry point.

---

## Accessibility
- All form inputs with proper labels and aria-descriptions
- Error messages linked to form fields via aria-describedby
- Focus indicators on all interactive elements (ring-2 ring-blue-500)
- Keyboard navigation through entire upload-to-download flow
- High contrast text (minimum WCAG AA compliance)