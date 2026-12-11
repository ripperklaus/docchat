"use client";

import { Fragment } from "react";
import { pages, type Citation, type Message } from "@/lib/api";

/** Renders answer text, turning [n] markers into clickable source chips. */
function AnswerText({ text, citations, onCite }: { text: string; citations: Citation[]; onCite: (c: Citation) => void }) {
  const lines = text.split("\n");
  return (
    <div className="space-y-2 leading-relaxed">
      {lines.map((line, i) => (
        <p key={i} className={/^([-*•]|\d+[.)])\s/.test(line) ? "pl-3" : ""}>
          {line.split(/(\[\d+\])/g).map((part, j) => {
            const m = part.match(/^\[(\d+)\]$/);
            if (!m) return <Fragment key={j}>{part}</Fragment>;
            const c = citations.find((x) => x.kind === "cited" && x.n === Number(m[1]));
            if (!c) return null;
            return (
              <button
                key={j}
                onClick={() => onCite(c)}
                title={`${c.documentTitle}${pages(c.pageStart, c.pageEnd) ? `, ${pages(c.pageStart, c.pageEnd)}` : ""}`}
                className={`mx-0.5 inline-flex h-5 min-w-5 -translate-y-0.5 items-center justify-center rounded px-1 align-middle text-[11px] font-semibold ${
                  c.outdated ? "bg-slate-200 text-slate-500" : "bg-brand-100 text-brand-700 hover:bg-brand-500 hover:text-white"
                }`}
              >
                {m[1]}
              </button>
            );
          })}
        </p>
      ))}
    </div>
  );
}

export function SourceList({ citations, onCite }: { citations: Citation[]; onCite: (c: Citation) => void }) {
  return (
    <ol className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
      {citations.map((c) => (
        <li key={`${c.kind}-${c.n}`}>
          <button onClick={() => onCite(c)} className="group flex w-full items-start gap-2 text-left text-xs">
            <span
              className={`mt-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded px-1 text-[10px] font-semibold ${
                c.kind === "related" ? "bg-slate-100 text-slate-500" : "bg-brand-100 text-brand-700"
              }`}
            >
              {c.n}
            </span>
            <span className="min-w-0 flex-1">
              <span className="font-medium text-slate-700 group-hover:text-brand-700 group-hover:underline">{c.documentTitle}</span>
              <span className="text-slate-500">
                {" "}
                · v{c.versionNo}
                {pages(c.pageStart, c.pageEnd) ? ` · ${pages(c.pageStart, c.pageEnd)}` : ""}
              </span>
              {c.outdated && <span className="ml-1 rounded bg-slate-100 px-1 text-[10px] text-slate-500">older version, replaced</span>}
              <span className="mt-0.5 block truncate italic text-slate-500">“{c.quote}”</span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

const REASONS: Record<string, string> = {
  model_declined: "the model found no answer in the passages it was given.",
  unverified: "an answer was drafted, but its quotes couldn't be matched word-for-word to your documents, so it was withheld.",
  invalid_output: "the model's reply wasn't in the expected format.",
  no_relevant_passages: "nothing in your documents looked related to the question.",
  source_changed: "the document changed while the answer was being written.",
};

export default function MessageView({ message, onCite }: { message: Message; onCite: (c: Citation) => void }) {
  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-brand-600 px-4 py-2 text-sm text-white">
          {message.content}
        </div>
      </div>
    );
  }

  const cited = message.citations.filter((c) => c.kind === "cited");
  const related = message.citations.filter((c) => c.kind === "related");

  if (message.status === "redacted") {
    return <div className="rounded-xl border border-dashed border-slate-300 px-4 py-3 text-sm italic text-slate-500">{message.content}</div>;
  }
  if (message.status === "error") {
    return <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{message.content}</div>;
  }
  if (message.status === "not_found") {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <p className="font-medium">No reliable answer found</p>
        <p className="mt-1 text-amber-800">{message.content}</p>
        {message.meta.reason && REASONS[message.meta.reason] && (
          <p className="mt-1 text-xs text-amber-700">Why: {REASONS[message.meta.reason]}</p>
        )}
        {related.length > 0 && (
          <>
            <p className="mt-3 text-xs font-medium uppercase tracking-wide text-amber-700">Closest passages (may not answer the question)</p>
            <SourceList citations={related} onCite={onCite} />
          </>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm">
      <AnswerText text={message.content} citations={cited} onCite={onCite} />
      {message.meta.gaps && (
        <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <span className="font-medium">Not covered by your documents:</span> {message.meta.gaps}
        </p>
      )}
      {!!message.meta.droppedSentences && (
        <p className="mt-2 text-xs text-slate-500">
          {message.meta.droppedSentences} statement{message.meta.droppedSentences > 1 ? "s were" : " was"} removed because it couldn&apos;t
          be matched word-for-word to your documents.
        </p>
      )}
      {cited.length > 0 && <SourceList citations={cited} onCite={onCite} />}
    </div>
  );
}
