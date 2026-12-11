"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import CitationPanel from "@/components/CitationPanel";
import DocumentsPanel from "@/components/DocumentsPanel";
import MessageView from "@/components/MessageView";
import { api, ApiError, type Citation, type Conversation, type DocumentInfo, type Message, type User } from "@/lib/api";

export default function Home() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [documents, setDocuments] = useState<DocumentInfo[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [citation, setCitation] = useState<Citation | null>(null);
  const [scope, setScope] = useState<string[]>([]); // empty = all documents
  const [scopeOpen, setScopeOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  const handleAuthError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) router.replace("/login");
      else setError((err as Error).message);
    },
    [router],
  );

  const loadDocuments = useCallback(async () => {
    try {
      const { documents } = await api.documents();
      setDocuments(documents);
      setScope((s) => s.filter((id) => documents.some((d) => d.id === id)));
    } catch (err) {
      handleAuthError(err);
    }
  }, [handleAuthError]);

  const loadConversations = useCallback(async () => {
    try {
      setConversations((await api.conversations()).conversations);
    } catch (err) {
      handleAuthError(err);
    }
  }, [handleAuthError]);

  useEffect(() => {
    api
      .me()
      .then(({ user }) => {
        setUser(user);
        loadDocuments();
        loadConversations();
      })
      .catch(() => router.replace("/login"));
  }, [router, loadDocuments, loadConversations]);

  // Poll while something is being processed.
  const processing = documents.some((d) => d.pending && (d.pending.status === "queued" || d.pending.status === "processing"));
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(loadDocuments, 2000);
    return () => clearInterval(t);
  }, [processing, loadDocuments]);

  // Reload the conversation when documents change (deletions redact old answers, new versions mark citations outdated).
  const docsSignature = documents.map((d) => `${d.id}:${d.current?.versionNo}`).join(",");
  useEffect(() => {
    if (!activeId) return;
    api
      .messages(activeId)
      .then(({ messages }) => setMessages(messages))
      .catch(handleAuthError);
  }, [activeId, docsSignature, handleAuthError]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, asking]);

  async function send(e?: React.FormEvent) {
    e?.preventDefault();
    const q = question.trim();
    if (!q || asking) return;
    setAsking(true);
    setError(null);
    setQuestion("");
    try {
      let id = activeId;
      if (!id) {
        const { conversation } = await api.createConversation(q.slice(0, 80));
        id = conversation.id;
        setActiveId(id);
        setConversations((c) => [conversation, ...c]);
      }
      const optimistic: Message = {
        id: `tmp-${Date.now()}`,
        role: "user",
        content: q,
        status: "ok",
        meta: {},
        createdAt: new Date().toISOString(),
        citations: [],
      };
      setMessages((m) => [...m, optimistic]);
      const { message } = await api.ask(id, q, scope.length ? scope : null);
      setMessages((m) => [...m, message]);
    } catch (err) {
      setQuestion(q);
      handleAuthError(err);
    } finally {
      setAsking(false);
    }
  }

  function newChat() {
    setActiveId(null);
    setMessages([]);
    setCitation(null);
  }

  async function removeConversation(id: string) {
    await api.deleteConversation(id).catch(handleAuthError);
    if (id === activeId) newChat();
    loadConversations();
  }

  const ready = documents.filter((d) => d.current);

  if (!user) return <div className="flex h-full items-center justify-center text-sm text-slate-500">Loading…</div>;

  return (
    <div className="flex h-full">
      {/* Conversations */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-200 bg-white md:flex">
        <div className="flex items-center gap-2 px-4 py-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand-600 text-sm font-bold text-white">D</div>
          <span className="font-semibold">DocChat</span>
        </div>
        <div className="px-3">
          <button className="btn-primary w-full" onClick={newChat}>
            + New chat
          </button>
        </div>
        <ul className="mt-3 flex-1 space-y-0.5 overflow-y-auto px-2">
          {conversations.map((c) => (
            <li key={c.id} className="group flex items-center">
              <button
                onClick={() => {
                  setActiveId(c.id);
                  setCitation(null);
                }}
                className={`min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm ${
                  c.id === activeId ? "bg-slate-100 font-medium" : "text-slate-600 hover:bg-slate-50"
                }`}
              >
                {c.title}
              </button>
              <button
                onClick={() => removeConversation(c.id)}
                className="invisible px-1 text-xs text-slate-400 hover:text-red-600 group-hover:visible"
                aria-label="Delete conversation"
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
        <div className="relative border-t border-slate-200 p-3">
          <button className="btn-ghost w-full justify-start truncate" onClick={() => setAccountOpen((o) => !o)}>
            {user.email}
          </button>
          {accountOpen && <AccountMenu onClose={() => setAccountOpen(false)} />}
        </div>
      </aside>

      {/* Chat */}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-4 py-2.5">
          <div className="relative">
            <button className="btn-ghost border border-slate-200" onClick={() => setScopeOpen((o) => !o)}>
              Searching: {scope.length === 0 ? `all documents (${ready.length})` : `${scope.length} selected`} ▾
            </button>
            {scopeOpen && (
              <div className="absolute left-0 top-full z-20 mt-1 w-80 rounded-lg border border-slate-200 bg-white p-2 shadow-lg">
                <button className="btn-ghost w-full justify-start" onClick={() => setScope([])}>
                  {scope.length === 0 ? "✓ " : ""}All documents
                </button>
                <div className="my-1 border-t border-slate-100" />
                <div className="max-h-64 overflow-y-auto">
                  {ready.map((d) => (
                    <label key={d.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-slate-50">
                      <input
                        type="checkbox"
                        checked={scope.includes(d.id)}
                        onChange={(e) => setScope((s) => (e.target.checked ? [...s, d.id] : s.filter((x) => x !== d.id)))}
                      />
                      <span className="truncate">{d.title}</span>
                    </label>
                  ))}
                  {ready.length === 0 && <p className="px-2 py-1.5 text-sm text-slate-500">No ready documents yet.</p>}
                </div>
                <div className="mt-1 flex justify-end">
                  <button className="btn-ghost text-xs" onClick={() => setScopeOpen(false)}>
                    Done
                  </button>
                </div>
              </div>
            )}
          </div>
          <span className="ml-auto hidden text-xs text-slate-500 xl:block">Answers only use your documents, and every claim is quoted.</span>
          <button className="btn-ghost ml-auto border border-slate-200 lg:hidden" onClick={() => setPanelOpen((o) => !o)}>
            {panelOpen ? "Close" : `Documents (${documents.length})`}
          </button>
        </header>

        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
            {messages.length === 0 && !asking && (
              <div className="py-16 text-center">
                <h1 className="text-xl font-semibold">Ask your documents anything</h1>
                <p className="mx-auto mt-2 max-w-md text-sm text-slate-500">
                  {ready.length === 0
                    ? "Start by uploading a document on the right. PDFs with tables, Word files, Markdown, text and CSV all work."
                    : "Every answer links to the exact passage it came from. If your documents don't say, you'll be told so instead of getting a guess."}
                </p>
              </div>
            )}
            {messages.map((m) => (
              <MessageView key={m.id} message={m} onCite={setCitation} />
            ))}
            {asking && (
              <div className="flex items-center gap-2 text-sm text-slate-500">
                <span className="h-2 w-2 animate-pulse rounded-full bg-brand-500" /> Searching your documents and checking quotes…
              </div>
            )}
            <div ref={bottom} />
          </div>
        </div>

        <form onSubmit={send} className="border-t border-slate-200 bg-white p-3">
          {error && <p className="mx-auto mb-2 max-w-3xl rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <textarea
              className="input max-h-40 min-h-[44px] resize-none"
              rows={1}
              placeholder={ready.length ? "Ask a question about your documents…" : "Upload a document first…"}
              value={question}
              maxLength={2000}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <button className="btn-primary h-[44px] px-4" disabled={asking || !question.trim()}>
              Ask
            </button>
          </div>
        </form>
      </main>

      {/* Documents / source viewer */}
      <aside
        className={`${
          panelOpen || citation ? "fixed inset-y-0 right-0 z-40 block shadow-xl lg:static lg:shadow-none" : "hidden"
        } w-96 max-w-full shrink-0 border-l border-slate-200 bg-slate-50 lg:block`}
      >
        {citation ? (
          <CitationPanel citation={citation} onClose={() => setCitation(null)} />
        ) : (
          <DocumentsPanel documents={documents} onChange={loadDocuments} />
        )}
      </aside>
    </div>
  );
}

function AccountMenu({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="absolute bottom-full left-3 right-3 z-30 mb-2 rounded-lg border border-slate-200 bg-white p-2 shadow-lg">
      {!confirming ? (
        <>
          <button
            className="btn-ghost w-full justify-start"
            onClick={async () => {
              await api.logout();
              router.replace("/login");
            }}
          >
            Sign out
          </button>
          <button className="btn-ghost w-full justify-start text-red-600 hover:bg-red-50" onClick={() => setConfirming(true)}>
            Delete account…
          </button>
        </>
      ) : (
        <form
          className="space-y-2 p-1"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api.deleteAccount(password);
              router.replace("/signup");
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        >
          <p className="text-xs text-slate-600">This permanently deletes your account, documents and chats. Enter your password to confirm.</p>
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
          {error && <p className="text-xs text-red-600">{error}</p>}
          <div className="flex justify-end gap-1">
            <button type="button" className="btn-ghost text-xs" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-danger text-xs">Delete everything</button>
          </div>
        </form>
      )}
    </div>
  );
}
