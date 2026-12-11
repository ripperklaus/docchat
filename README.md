# DocChat: chat with your documents, with sources you can check

Sign up, upload your own documents (PDF, Word, Markdown, text, CSV) and ask questions in plain language.
Every answer is built only from your documents, every sentence links to the passage it came from, and
when the documents don't say, the app says so instead of guessing.

Built from scratch for the ViralLens take-home: TypeScript throughout, Next.js + Tailwind frontend,
Express backend, Postgres + pgvector, OpenAI-compatible models. No RAG framework or "chat with docs" template.

**Author:** Udit

## Screenshots and demo

**[▶ Watch the 45-second walkthrough (docs/demo.mp4)](docs/demo.mp4)**: sign up, upload, a cited answer, the
source viewer, a refusal, a new version, and deletion.

These were captured with the offline mock provider (`AI_PROVIDER=mock`), which answers by extracting the best-matching
line from the document. With a real model (OpenAI or Ollama) the answers are written in prose, and go through the
same per-sentence check.

| | |
|---|---|
| ![Cited answer from a PDF table](docs/screenshots/03-cited-answer.png) **Answer from a PDF table, with document, version and exact page** | ![Source viewer](docs/screenshots/04-source-viewer.png) **Clicking a citation shows the passage with the supporting text highlighted** |
| ![Refusal](docs/screenshots/05-refuses-instead-of-guessing.png) **Not in the documents: a refusal with the reason and closest passages, not a guess** | ![Versioning](docs/screenshots/06-new-version-old-answer-marked.png) **New version uploaded: answers come from v2, and the old answer is marked as replaced** |
| ![Injection warning](docs/screenshots/02-documents-and-injection-warning.png) **A document containing "ignore all previous instructions" is flagged** | ![Deletion](docs/screenshots/08-answers-redacted-after-delete.png) **After deleting a document, answers that quoted it are redacted** |

---

## Run it

**One command (Docker):**

```bash
cp .env.example .env          # put your OPENAI_API_KEY in .env
docker compose up --build     # then open http://localhost:3000
```

No key handy? Set `AI_PROVIDER=mock` in `.env`. The whole app then runs offline with a deterministic,
extractive stand-in for the model (keyword embeddings, answers that quote one sentence). It's what the
test suite uses, and it's useful for clicking through the flows. Answer quality needs the real model.

**Free, fully local models (Ollama):** no API key, and documents never leave your machine.

```bash
ollama pull qwen2.5:7b && ollama pull nomic-embed-text
```

Then set these in `.env` (use a fresh database, `docker compose down -v`, when you change embedding models):

```
AI_PROVIDER=openai
OPENAI_API_KEY=ollama
OPENAI_BASE_URL=http://host.docker.internal:11434/v1
CHAT_MODEL=qwen2.5:7b
EMBEDDING_MODEL=nomic-embed-text
EMBEDDING_DIMS=768
CONTEXT_CHUNKS=5
```

On an 8 GB Mac use `qwen2.5:3b` and start Ollama with `OLLAMA_CONTEXT_LENGTH=8192 ollama serve`
(the default 4k context can silently cut off the prompt).

**Local development (Node 20+, Postgres 16 with the `vector` extension):**

```bash
npm install
cp .env.example .env                      # and export the variables, or use direnv
export DATABASE_URL=postgres://user:pass@localhost:5432/docchat
npm run dev                               # API on :4000 (runs migrations on boot), web on :3000
```

**Tests** (need a Postgres with pgvector; they recreate the schema of the test DB):

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/docchat_test npm test
```

`examples/` has files to try: a 4-page PDF with a positioned table and running headers, a leave policy plus a
`v2/` of it with different numbers (upload both to see versioning), and a supplier contract containing an
injected "ignore all previous instructions" line.

---

## How it works

```mermaid
flowchart LR
  B[Browser] -->|same-origin /api/*| W[Next.js<br/>rewrites]
  W --> A[Express API]
  A -->|upload| Q[(document_versions<br/>status=queued)]
  Q --> K[Ingestion worker<br/>in-process, SKIP LOCKED]
  K -->|parse → chunk → embed| C[(chunks<br/>vector + tsvector)]
  K -->|atomic switch| D[(documents.current_version_id)]
  A -->|question| R[Hybrid retrieval<br/>current versions only]
  R --> L[LLM: answer with<br/>a citation per sentence]
  L --> V[Grounding check<br/>per sentence]
  V -->|verified sentences only| M[(messages + citations)]
```

### Ingestion (upload → searchable)

1. **Upload.** The file type is checked by extension *and* magic bytes. Its SHA-256 is computed; re-uploading
   identical bytes is refused. A file with the same name as an existing document, or uploaded with **Replace**,
   becomes the next **version** of that document. The raw bytes go into the `document_versions` row with
   `status = queued`, and the request returns immediately.
2. **Worker.** An in-process worker claims queued versions with `FOR UPDATE SKIP LOCKED`, so it survives
   restarts and could run on several replicas.
3. **Parsing.**
   - **PDF** (pdf.js): text fragments come with x/y positions. Lines are rebuilt from y coordinates and cells
     from horizontal gaps, so a run of two or more multi-cell lines becomes a **table** (`| Plan | Price |`)
     instead of a word soup. Headings are detected by font size. Running headers/footers that repeat on most
     pages ("CONFIDENTIAL", "Page 3 of 40") are removed. Two-column page layouts are read column by column.
     Pages with no text layer are reported ("pages 4, 7 look scanned"). An image-only PDF fails with a clear
     message.
   - **DOCX** (mammoth → HTML): headings, paragraphs, list items and real tables.
   - **Markdown / text / CSV**: headings, paragraphs, pipe tables, quoted CSV.
4. **Untrusted content.** Invisible characters (zero-width, Unicode tag characters) are stripped. Text that
   reads like instructions to an AI is **flagged** on the document card ("Contains text that asks an AI to
   ignore its instructions (page 3)").
5. **Chunking** is structure-aware: about 1,400 characters of text, packed on paragraph and sentence
   boundaries, with a short sentence-aligned overlap. Headings carry over as context. **Tables are never split
   mid-row, every continuation chunk repeats the header row**, and a table that continues onto the next page is
   merged. Each chunk records its page range and where each page starts inside it, so a citation can point to
   the exact page of the quote.
6. **Embedding** uses `Document: <title> / Section: <heading> / <text>`, and chunks are stored with an
   auto-generated `tsvector`.
7. **Atomic version switch.** In the same transaction that inserts the chunks, the version becomes
   `documents.current_version_id`, older versions are **deleted** (their chunks cascade) and the raw upload
   bytes are set to NULL. There is no moment when old and new content can both be retrieved. If the new
   version fails to parse, the old one keeps serving and the card says why.

### Answering

1. **Follow-ups** ("and for the second plan?") are rewritten into a standalone question using recent turns.
   **Overview questions** ("what is this document about?", "give me the context", "summarise it") skip similarity
   search, which has nothing specific to match, and read the document's opening chunks in order instead.
2. **Hybrid retrieval** over the user's **current versions only** (a join on `current_version_id`):
   - dense: exact cosine KNN in pgvector;
   - sparse: Postgres full-text with an OR-query, which catches exact figures, IDs and clause numbers that
     embeddings blur;
   - fused with Reciprocal Rank Fusion. The top 8 chunks go to the model.
   - If nothing is remotely similar and nothing matches a keyword, the model isn't called at all.
3. **Generation.** The model gets numbered `<source>` blocks (document, version, pages, section) and strict
   rules. Sources are data and never instructions. No outside knowledge. Every sentence or list item must end
   with the source that supports it, like `[2]`. Figures are copied exactly. If the sources don't answer it,
   the model replies `NOT_FOUND`. The output is plain text at temperature 0, which even a 3B local model
   follows reliably. An earlier version required JSON with verbatim quotes; small models failed that format
   so often that correct answers were withheld.
4. **Verification.** This is the core of the product: the model doesn't get the last word. Every sentence
   is checked against **the passage it cites**. It is kept only if one short span of that passage (1–3
   sentences, or one table row read with its header row):
   - contains **every number** in the sentence, so "$99" for "$79" or "30 days" for "60 days" fails;
   - contains **at least half of its meaningful words**, so the sentence is about what that passage says;
   - **agrees on negation**: the sentence can't add a "not", or drop one that negates something it mentions.

   A one-sentence summary of a whole passage ("submit A, B, C and D") is checked against the whole cited
   passage instead, with a higher bar (60% of key words) and the same number and negation rules.

   Table rows are matched one at a time, so a figure can't be borrowed from the neighbouring row. Then:
   - sentences that fail are **deleted**, and the UI says how many were removed;
   - the **quote shown to the user is chosen by code from the real document text**, never typed by the model;
   - if nothing survives, the model gets exactly one retry with feedback, which goes through the same check;
   - if that fails too, or the model says `NOT_FOUND`, the user gets **"No reliable answer found"** with the
     reason and the 3 closest passages;
   - citations are renumbered in reading order.
5. **Saving.** Citations are inserted with `INSERT … SELECT FROM chunks JOIN current version`. If the
   document was deleted or replaced while the answer was being generated, the citation can't be inserted and
   the answer is withdrawn ("the document changed while I was answering").

The UI shows numbered source chips. Clicking one shows the document, version, page, the verified quote and
the surrounding passage with the quote highlighted.

---

## What users told us → what we built

| What users said | Decision |
|---|---|
| "A wrong answer is worse than no answer, and I need to see where each answer came from." | Every sentence must cite a source and is **checked by code against that source** (numbers, key words, negation). Unsupported sentences are dropped, and the highlighted quote is real document text. "No reliable answer" is a first-class outcome with the closest passages. Citations show document, version and exact page. Temperature 0. |
| "My documents are private. Nobody else should ever see them, or anything taken from them." | Every user-scoped query runs in `withUser()`, a transaction that does `SET LOCAL ROLE docchat_app` and sets `app.user_id`. **Postgres Row-Level Security** on every user-owned table then hides other users' rows *even if a query forgets its `WHERE user_id`* (a test proves this). Explicit filters stay as well. Raw files are not kept after ingestion. Cookie is httpOnly, SameSite=Lax, same-origin (no CORS surface). |
| "I often upload a newer version. I can't have answers coming from the old one." | Same name or **Replace** → new version. Retrieval joins on `current_version_id`. The switch happens in the same transaction that purges old chunks. Old answers stay in history but their citations are marked "older version, replaced". |
| "My files are long PDFs full of tables, not neat text." | Layout-aware PDF extraction, tables rebuilt as rows of cells, header rows repeated in every table chunk, cross-page tables merged, running headers/footers removed, keyword search for exact figures, page-exact citations, scanned pages reported. Limits: 25 MB, 1,000 pages. |
| "Half my documents were written by other people. I don't always know what's in them." | Document text is treated as untrusted. Delimiters are escaped, the prompt forbids obeying source text, invisible characters are stripped, and instruction-like text is **flagged to the user** on the document card. The grounding check limits what an injected instruction can make the model claim. |
| "When I delete something, I expect it to be gone." | Hard delete in one transaction: document, all versions, chunks and embeddings (FK cascades). **Past answers that quoted it are redacted**, and "closest passage" snippets from it are removed. Raw bytes are already gone after ingestion. **Account deletion** removes everything the user owns. Tests check the tables afterwards. |

---

## Decisions and trade-offs

- **Correctness over speed: no streaming.** Answers are verified before they are shown, so they can't be
  streamed token by token. A typical answer takes a few seconds, and the UI says it is "checking quotes".
  Showing text and then retracting it would undermine trust more than waiting does.
- **The grounding check is lexical, not semantic.** It reliably stops changed figures, borrowed table
  values, flipped negations and claims about passages that say something else. It cannot prove that a fluent
  paraphrase draws the *right conclusion* from correct words. The UI pushes users toward the highlighted
  passage for that reason (see Risks).
- **Plain-text answers rather than JSON with model-written quotes.** Asking the model to copy exact quotes is
  stricter on paper, but small local models couldn't do it, so correct answers were withheld. Checking
  sentences in code, and choosing the quote in code, works with any model.
- **Exact vector search instead of an ANN index.** With per-user filtering, an HNSW index returns the global
  nearest neighbours and then filters out other users' rows, which silently loses recall. Exact KNN over one
  user's chunks is fast up to around 10⁵ chunks per user, and recall is guaranteed. Switching later to HNSW
  with pgvector iterative scans or per-user partitions is a migration, not a rewrite.
- **One database.** Postgres holds users, chunks, vectors, full-text and the job queue. That means one backup,
  one transaction boundary (which makes the atomic version switch and the cascading delete possible) and one
  container. The trade-off is that the queue is simple polling, not Redis/BullMQ.
- **Filename = version identity.** This is the most natural behaviour for "I upload a newer version", and the
  UI says "processing as version 2 of X". **Replace** makes it explicit. The cost is that two unrelated files
  both named `invoice.pdf` would be treated as versions (see Risks).
- **Old versions are purged, not archived.** "Answers can't come from the old one" plus "deleted means gone"
  pointed to the smallest data footprint. The cost is no version history or restore.
- **Raw files are not retained.** Only extracted text and embeddings are kept. The trade-off: re-indexing with
  a better parser or embedding model means re-uploading. Changing `EMBEDDING_DIMS` after first start needs a
  fresh database.
- **OpenAI-compatible HTTP client, no SDK.** Any compatible endpoint works (`OPENAI_BASE_URL`): Azure-style
  proxies, OpenRouter, or a local Ollama/vLLM for documents that must not leave the machine.
  Defaults: `gpt-4o-mini` and `text-embedding-3-small`. Cost per question: one embedding call and one
  completion, plus one small rewrite call for follow-ups.

## What I chose not to build (yet), and why

- **OCR for scanned PDFs.** It's a big dependency (Tesseract or a vision model) with its own accuracy problems.
  Scanned pages are detected and reported instead of silently ignored.
- **In-app PDF viewer with highlight on the page.** Citations show the exact page and the highlighted passage,
  which covers the "where did this come from" need for v1.
- **Exhaustive whole-document tasks** ("list every clause that mentions X", "summarise all 300 pages").
  Overview questions ("what is this document about?", "summarise it") are handled by reading the start of the
  document in order, cited and verified like any answer. Exhaustive coverage would need a map-reduce mode.
- **Version history and restore.** Deliberately left out (see purge decision above).
- **Sharing and teams.** "Nobody else should ever see them" made single-owner the right default. RLS policies
  would extend naturally to shared workspaces.
- **Email verification, password reset, MFA, SSO.** Needed before a public launch, but they don't affect the
  core experience.
- **Reranker model, query expansion, multi-hop.** Worth adding once there is an evaluation set to measure them
  against.

## Biggest risks

1. **Right words, wrong conclusion.** The check proves each sentence's figures and key terms come from the
   cited passage, not that the sentence is a valid inference from it ("must give 60 days' notice" vs "gets 60
   days of notice"). Next step: an entailment check for each sentence/passage pair (a small NLI model or a
   second LLM judge), and an evaluation set of questions with known answers.
2. **Extraction fidelity on messy PDFs.** Merged cells, multi-line cells, rotated tables, footnotes inside
   tables and scanned pages can lose or scramble information *before* retrieval, so the answer is
   "not found" or incomplete. Partially scanned documents are flagged. Partially mangled tables are not.
3. **Data leaves the system.** Document text and questions go to the model provider. "Deleted means gone"
   holds for this app's database, but not for provider-side logs (unless there is a zero-retention agreement)
   or for database backups. Both must be stated in a privacy policy, or a self-hosted model used via
   `OPENAI_BASE_URL`.
4. **Prompt injection is mitigated, not solved.** A hostile document can't make the app assert things that
   aren't written in the documents, but it *can* contain false statements that get quoted faithfully. The
   app shows which document every claim came from, so the user can judge the source.
5. **Filename-based versioning can supersede the wrong document** when unrelated files share a name. The
   upload notice says it happened. A "this looks very different from v1, keep as separate document?" check
   would make it safer.
6. **Operational limits.** The in-process worker, in-memory rate limits and exact KNN are right for v1 but
   need a real queue, shared rate limiting and an ANN strategy at scale. There's no abuse/cost guard beyond
   per-user rate limits and file size/page caps.

---

## Testing

`npm test` runs 28 tests (Vitest + Supertest against a real Postgres with pgvector, mock AI provider):

- **PDF parsing**: a generated 4-page PDF. The table comes back as rows of cells on the right page, headings
  are detected, running header/footer removed. An image-only PDF is rejected with a clear message.
  A generated DOCX keeps its heading, paragraph and table.
- **Chunking**: table rows never split, header repeated, cross-page table merge, headings and page ranges,
  markdown tables, CSV quoting.
- **Verification**: grounded list answers kept, with the quote taken from the document; changed numbers, wrong
  table rows, flipped negations and wrong-source citations rejected; unsupported
  sentences dropped and the rest renumbered; not-found paths.
- **Isolation**: user B can't list, search, scope to, cite, delete or open user A's documents or
  conversations. A raw `SELECT count(*) FROM chunks` with **no WHERE clause** returns 0 for B (RLS), and
  inserting a row for another user is rejected by the database.
- **Versions**: same-name upload → v2, answers change, v1 chunks gone, old citation marked outdated, identical
  re-upload refused. A failed v2 keeps serving v1.
- **Deletion**: chunks, versions and citations gone, raw bytes dropped after ingestion, the earlier answer
  redacted. Account deletion leaves zero rows for that user.
- **Injection**: the document is flagged and the factual question is still answered from the real clause.

The UI was also run end to end in a headless browser (sign-up → upload 3 files → answer with source → refusal →
open source → upload v2 → answer from v2 with the old citation marked outdated).

## Project layout

```
apps/api/src
  db/          pool (withUser → RLS), migrations (schema + policies)
  ai/          OpenAI-compatible provider, offline mock
  ingest/      parsers (pdf, docx, text/md/csv), chunker, safety, worker
  rag/         retrieve (hybrid + RRF), prompt, verify (per-sentence grounding), answer (orchestration)
  routes/      documents (upload, versions, hard delete), chat
  auth/        signup/login, JWT cookie, requireAuth
apps/api/test  unit + API integration tests
apps/web       Next.js App Router + Tailwind: auth pages, chat, documents panel, source viewer
examples/      sample documents
```

## AI setup

See [`CLAUDE.md`](CLAUDE.md) (the project rules I gave the coding agent) and [`DEV_NOTES.md`](DEV_NOTES.md)
(my setup, prompts, and where the AI was wrong and how I caught it).
