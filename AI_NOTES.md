# How AI was used

The codebase was built with an AI coding agent (Claude) working under [`CLAUDE.md`](CLAUDE.md).
I set the architecture and the invariants first: RLS, current-version-only retrieval, verified quotes and
cascading deletion. The agent implemented them in small commits, and the test suite was written to pin each
invariant down. The main prompts were:

1. *"Here is the brief and the six user quotes. Propose an architecture where every quote maps to a concrete
   mechanism, then implement it: TypeScript, Next.js + Tailwind, Express, no RAG framework."*
2. *"Every answer must be backed by verbatim quotes that code verifies against the chunk text. Drop sentences
   that fail, and return 'not found' if nothing survives."*
3. *"Write integration tests that prove: user B can't see A's data even with a query missing its WHERE clause;
   a v2 upload makes v1 unanswerable; deleting a document leaves no chunks and redacts answers that quoted it."*

## Where the AI was wrong, and how it was caught

<!-- Pick the one you want to present (and add your own from reviewing the code / demo). All of these happened. -->

**1. Two-column PDF fix that silently misplaced text (caught in code review).**
To stop two-column pages from being read as one big two-column "table", the agent wrote `splitColumns`.
Its first version decided "this line spans both columns" with `left && right && !isColumnLine(line)`.
A line with a *short* fragment on the left (the last words of a paragraph, like "renewal.") and a full line on
the right fails `isColumnLine`, because the left cell is under 20 characters. So the whole line, including the
right column's text, was pushed into the left column's reading order. Right-column sentences would have ended
up in the middle of left-column paragraphs. That's exactly the kind of corruption that produces confident
wrong citations. Fix: a line spans the columns only if a single cell physically crosses the gutter.

**2. The table answer that "worked" but quoted the header row (caught by a test).**
The first integration run failed `expect(answer).toContain("$79")`. The answer was
`| Plan | Monthly price | Seats | Support |`: the header row, because it shared the most words with
"What is the monthly price of the Growth plan?". The bug was in the offline mock's scoring, not in the
pipeline. But it showed that a lexical scorer prefers table headers, which is why table chunks always carry
their header row and why the prompt tells the model to read values by matching headers.

**3. A race in the database pool (caught by reading test warnings, not failures).**
The agent registered pgvector types in a `pool.on("connect")` async handler. Tests passed, but `pg` warned
"client.query() when the client is already executing a query": the handler raced the first real query on
every new connection. Since vectors are sent as text literals and never read back, the hook was simply
removed.

**4. Toolchain drift (caught by the build).**
`npm install -D typescript` pulled TypeScript 7 (the native Go port), and in one step dependencies were
installed into a workspace folder instead of through the root workspace. The Next.js type check then failed
with "Cannot find module 'next'". The fix was to pin TypeScript `~5.9`, declare every dependency explicitly
and do a clean `npm install` from the root.
