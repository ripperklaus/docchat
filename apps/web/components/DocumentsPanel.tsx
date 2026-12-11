"use client";

import { useRef, useState } from "react";
import { api, type DocumentInfo } from "@/lib/api";

const ACCEPT = ".pdf,.docx,.md,.markdown,.txt,.csv";

function formatSize(bytes: number) {
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export default function DocumentsPanel({
  documents,
  onChange,
}: {
  documents: DocumentInfo[];
  onChange: () => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const [replaceTarget, setReplaceTarget] = useState<DocumentInfo | null>(null);
  const [dragging, setDragging] = useState(false);
  const [notices, setNotices] = useState<{ id: number; kind: "error" | "info"; text: string }[]>([]);
  const [confirmDelete, setConfirmDelete] = useState<DocumentInfo | null>(null);
  const [uploading, setUploading] = useState(0);

  const notify = (kind: "error" | "info", text: string) => {
    const id = Date.now() + Math.random();
    setNotices((n) => [...n, { id, kind, text }]);
    setTimeout(() => setNotices((n) => n.filter((x) => x.id !== id)), 7000);
  };

  async function uploadFiles(files: File[], documentId?: string) {
    for (const file of files) {
      setUploading((n) => n + 1);
      try {
        const res = await api.upload(file, documentId);
        if (res.isNewVersion || documentId) {
          notify("info", `“${file.name}” is being processed as version ${res.document.pending?.versionNo ?? ""} of “${res.document.title}”. Answers switch to it once it's ready.`);
        }
      } catch (err) {
        notify("error", `${file.name}: ${(err as Error).message}`);
      } finally {
        setUploading((n) => n - 1);
        onChange();
      }
    }
  }

  async function doDelete(doc: DocumentInfo) {
    setConfirmDelete(null);
    try {
      await api.deleteDocument(doc.id);
      notify("info", `Deleted “${doc.title}”.`);
    } catch (err) {
      notify("error", (err as Error).message);
    }
    onChange();
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-slate-200 px-4 py-3">
        <h2 className="text-sm font-semibold">Your documents</h2>
        <p className="text-xs text-slate-500">Private to your account. Same file name = new version.</p>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            uploadFiles([...e.dataTransfer.files]);
          }}
          className={`w-full rounded-lg border-2 border-dashed px-3 py-5 text-center text-sm transition ${
            dragging ? "border-brand-500 bg-brand-50" : "border-slate-300 hover:border-brand-500 hover:bg-white"
          }`}
        >
          <span className="font-medium text-brand-600">Upload files</span> or drag them here
          <span className="mt-1 block text-xs text-slate-500">PDF, DOCX, Markdown, TXT, CSV · up to 25 MB</span>
          {uploading > 0 && <span className="mt-1 block text-xs text-brand-600">Uploading…</span>}
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          onChange={(e) => {
            uploadFiles([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <input
          ref={replaceInput}
          type="file"
          accept={ACCEPT}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f && replaceTarget) uploadFiles([f], replaceTarget.id);
            setReplaceTarget(null);
            e.target.value = "";
          }}
        />
      </div>

      {notices.length > 0 && (
        <div className="space-y-2 px-3 pb-2">
          {notices.map((n) => (
            <p
              key={n.id}
              className={`rounded-md px-3 py-2 text-xs ${n.kind === "error" ? "bg-red-50 text-red-700" : "bg-brand-50 text-brand-700"}`}
            >
              {n.text}
            </p>
          ))}
        </div>
      )}

      <ul className="flex-1 space-y-2 overflow-y-auto px-3 pb-4">
        {documents.length === 0 && (
          <li className="px-1 py-6 text-center text-sm text-slate-500">No documents yet. Upload one to start asking questions.</li>
        )}
        {documents.map((d) => (
          <DocumentRow
            key={d.id}
            doc={d}
            onReplace={() => {
              setReplaceTarget(d);
              replaceInput.current?.click();
            }}
            onDelete={() => setConfirmDelete(d)}
          />
        ))}
      </ul>

      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal>
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl">
            <h3 className="font-semibold">Delete “{confirmDelete.title}”?</h3>
            <p className="mt-2 text-sm text-slate-600">
              This permanently removes every version of the document, its search index, and the text of any past answers that
              quoted it. This can&apos;t be undone.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button className="btn-ghost" onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
              <button className="btn-danger" onClick={() => doDelete(confirmDelete)}>
                Delete permanently
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DocumentRow({ doc, onReplace, onDelete }: { doc: DocumentInfo; onReplace: () => void; onDelete: () => void }) {
  const [showWarnings, setShowWarnings] = useState(false);
  const pending = doc.pending;
  const busy = pending && (pending.status === "queued" || pending.status === "processing");
  const warnings = doc.current?.warnings ?? [];

  return (
    <li className="rounded-lg border border-slate-200 bg-white p-3 text-sm shadow-sm">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium" title={doc.current?.filename ?? pending?.filename}>
            {doc.title}
          </p>
          {doc.current ? (
            <p className="text-xs text-slate-500">
              v{doc.current.versionNo}
              {doc.current.pageCount ? ` · ${doc.current.pageCount} pages` : ""} · {formatSize(doc.current.sizeBytes)}
            </p>
          ) : (
            !busy && <p className="text-xs text-slate-500">Not searchable</p>
          )}
        </div>
        <div className="flex shrink-0 gap-1">
          <button className="btn-ghost px-2 py-1 text-xs" onClick={onReplace} title="Upload a newer version">
            Replace
          </button>
          <button className="btn-ghost px-2 py-1 text-xs text-red-600 hover:bg-red-50 hover:text-red-700" onClick={onDelete}>
            Delete
          </button>
        </div>
      </div>

      {busy && (
        <p className="mt-2 flex items-center gap-2 text-xs text-brand-700">
          <span className="h-2 w-2 animate-pulse rounded-full bg-brand-500" />
          {pending!.status === "queued" ? "Queued" : "Reading & indexing"} v{pending!.versionNo}…
          {doc.current && <span className="text-slate-500">(answers still use v{doc.current.versionNo})</span>}
        </p>
      )}
      {pending?.status === "failed" && (
        <p className="mt-2 rounded bg-red-50 px-2 py-1 text-xs text-red-700">
          v{pending.versionNo} failed: {pending.error}
          {doc.current && ` Answers still use v${doc.current.versionNo}.`}
        </p>
      )}
      {warnings.length > 0 && (
        <div className="mt-2">
          <button className="text-xs font-medium text-amber-700 hover:underline" onClick={() => setShowWarnings((s) => !s)}>
            ⚠ {warnings.length} note{warnings.length > 1 ? "s" : ""} about this document
          </button>
          {showWarnings && (
            <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-amber-800">
              {warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}
