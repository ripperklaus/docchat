"use client";

import { pages, type Citation } from "@/lib/api";

/** Finds the quote inside the passage (ignoring case, spacing and table pipes) and returns [before, match, after]. */
function locate(context: string, quote: string): [string, string, string] | null {
  const norm = (s: string) => s.toLowerCase().replace(/[|\s]+/g, " ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  // Map each normalised character back to its index in the original string.
  const map: number[] = [];
  let out = "";
  let lastSpace = false;
  for (let i = 0; i < context.length; i++) {
    const ch = norm(context[i]);
    if (ch === " ") {
      if (lastSpace) continue;
      lastSpace = true;
    } else lastSpace = false;
    out += ch;
    map.push(i);
  }
  const q = norm(quote).trim().replace(/^["']|["']$/g, "");
  const at = q ? out.indexOf(q) : -1;
  if (at < 0) return null;
  const start = map[at];
  const end = map[at + q.length - 1] + 1;
  return [context.slice(0, start), context.slice(start, end), context.slice(end)];
}

export default function CitationPanel({ citation, onClose }: { citation: Citation; onClose: () => void }) {
  const parts = citation.context ? locate(citation.context, citation.quote) : null;
  const where = pages(citation.pageStart, citation.pageEnd);
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start gap-2 border-b border-slate-200 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
            {citation.kind === "cited" ? `Source ${citation.n}` : "Closest passage"}
          </p>
          <h2 className="truncate text-sm font-semibold">{citation.documentTitle}</h2>
          <p className="text-xs text-slate-500">
            Version {citation.versionNo}
            {where ? ` · ${where}` : ""}
          </p>
        </div>
        <button className="btn-ghost px-2" onClick={onClose} aria-label="Close source">
          ✕
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-4 text-sm">
        {citation.outdated && (
          <p className="mb-3 rounded-md bg-slate-100 px-3 py-2 text-xs text-slate-600">
            This answer came from version {citation.versionNo}, which has since been replaced. Ask again to get an answer from the
            current version.
          </p>
        )}
        {citation.kind === "cited" && (
          <>
            <p className="mb-1 text-xs font-medium text-slate-500">Quoted text (verified against the document)</p>
            <blockquote className="mb-4 border-l-4 border-brand-500 bg-brand-50 px-3 py-2 italic">“{citation.quote}”</blockquote>
          </>
        )}
        {citation.context ? (
          <>
            <p className="mb-1 text-xs font-medium text-slate-500">Surrounding passage</p>
            <div className="whitespace-pre-wrap rounded-md border border-slate-200 bg-white p-3 font-[450] leading-relaxed text-slate-700">
              {parts ? (
                <>
                  {parts[0]}
                  <mark>{parts[1]}</mark>
                  {parts[2]}
                </>
              ) : (
                citation.context
              )}
            </div>
          </>
        ) : (
          citation.kind === "related" && <p className="whitespace-pre-wrap text-slate-700">{citation.quote}</p>
        )}
      </div>
    </div>
  );
}
