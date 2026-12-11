# Dev notes

## My setup

I used Claude Code as a pair programmer, working under the rules in [`CLAUDE.md`](CLAUDE.md).
Before writing any code, I mapped each of the six user quotes in the brief to a concrete mechanism:

- verified quotes for trust
- Postgres RLS for privacy
- current-version-only retrieval for updates
- layout-aware parsing for tables
- untrusted-content handling for third-party documents
- cascading deletes for "gone means gone"

I wrote those invariants into `CLAUDE.md` so every change had to respect them, and I wrote tests to lock each one down.
I built it in small commits: schema first, then ingestion, retrieval and verification, the API, and finally the UI.

The main prompts I worked from:

1. *"Here's the brief and the six user quotes. Every quote has to map to a concrete mechanism. TypeScript,
   Next.js + Tailwind, Express, no RAG framework."*
2. *"Every sentence must cite a source, and code must check it against that source before the user sees it.
   Drop sentences that fail, and return 'not found' if nothing survives."*
3. *"Tests must prove: user B can't see A's data even with a query that has no WHERE clause; a v2 upload makes v1
   unanswerable; deleting a document leaves no chunks and redacts answers that quoted it."*

## Where the AI got it wrong, and how I caught it

**Two-column PDF handling that silently scrambled text (caught in code review).**
Two-column pages were being read as one wide two-column "table", so I had the AI add a `splitColumns` step.
Its first version treated a line as spanning both columns when `left && right && !isColumnLine(line)`.

Reviewing it, I noticed a problem with lines whose left side holds only a short fragment, like the last word of a paragraph ("renewal."). Those lines fail
`isColumnLine`, because the left cell is under 20 characters. The whole line, right column included, then got
pushed into the left column's reading order, and right-column sentences would land in the middle of left-column paragraphs.

That's exactly the kind of corruption that produces confident, wrong citations. I changed the rule: a line spans
the columns only if a single cell physically crosses the gutter.

### Other slips worth noting

- **A "tolerant" quote matcher that accepted a changed fact (caught by a test).** To cope with small models
  that shorten quotes, the AI loosened quote matching to "85% of words in order". I wrote a test with a lease
  clause: the quote said "thirty days" where the document says "sixty days", and the loose matcher **accepted
  it**, because one changed word out of fourteen is still 93%. For this product, that's the worst possible
  bug. The rule now is that a claim may drop words but never change them, and numbers and negations must match exactly.
- **A design that was right on paper and wrong in use (caught by using the app).** The first version made the
  model return JSON with verbatim quotes. With `qwen2.5:3b`, simple questions ("what do I need to submit?")
  came back "no reliable answer", even though retrieval had found exactly the right passage. My earlier Apple
  docs assistant used the same model with plain `[n]` citations and worked fine. So I switched to plain-text
  answers and moved the strictness into code: each sentence is checked against the passage it cites, and the
  quote shown to the user is picked from the document by code.

- **Table answers quoting the header row (caught by a test).** My integration test
  `expect(answer).toContain("$79")` failed. The answer was the table's header row, because it shared the most
  words with the question. The bug was in the offline mock's scoring. It confirmed why every table chunk carries its
  header row and why the prompt says to read values by matching headers.
- **A race in the DB pool (caught from test warnings).** pgvector type registration in an async
  `pool.on("connect")` handler raced the first query on each connection, and `pg` warned about overlapping
  queries. Vectors are sent as text and never read back, so I removed the hook.
- **Toolchain drift (caught by the build).** `npm install -D typescript` pulled TypeScript 7 (the native port),
  and some dependencies landed outside the root workspace. The Next.js type check failed. I pinned TypeScript
  `~5.9`, declared every dependency explicitly and reinstalled from the root.
