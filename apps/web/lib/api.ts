export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isForm = init.body instanceof FormData;
  const res = await fetch(`/api${path}`, {
    ...init,
    credentials: "same-origin",
    headers: isForm ? init.headers : { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status);
  return body as T;
}

export interface User {
  id: string;
  email: string;
}

export interface DocumentInfo {
  id: string;
  title: string;
  updatedAt: string;
  current: {
    id: string;
    versionNo: number;
    filename: string;
    sizeBytes: number;
    pageCount: number | null;
    chunkCount: number;
    warnings: string[];
    processedAt: string;
  } | null;
  pending: {
    id: string;
    versionNo: number;
    filename: string;
    status: "queued" | "processing" | "ready" | "failed";
    error: string | null;
  } | null;
}

export interface Citation {
  n: number;
  kind: "cited" | "related";
  documentId: string | null;
  documentTitle: string;
  versionNo: number;
  pageStart: number | null;
  pageEnd: number | null;
  quote: string;
  outdated: boolean;
  context: string | null;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "ok" | "not_found" | "redacted" | "error";
  meta: { droppedSentences?: number; gaps?: string; searchedFor?: string; reason?: string };
  createdAt: string;
  citations: Citation[];
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
}

export const api = {
  me: () => request<{ user: User }>("/auth/me"),
  signup: (email: string, password: string) =>
    request<{ user: User }>("/auth/signup", { method: "POST", body: JSON.stringify({ email, password }) }),
  login: (email: string, password: string) =>
    request<{ user: User }>("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
  deleteAccount: (password: string) =>
    request<void>("/account", { method: "DELETE", body: JSON.stringify({ password }) }),

  documents: () => request<{ documents: DocumentInfo[] }>("/documents"),
  upload: (file: File, documentId?: string) => {
    const form = new FormData();
    form.append("file", file);
    if (documentId) form.append("documentId", documentId);
    return request<{ document: DocumentInfo; isNewVersion: boolean }>("/documents", { method: "POST", body: form });
  },
  deleteDocument: (id: string) => request<void>(`/documents/${id}`, { method: "DELETE" }),

  conversations: () => request<{ conversations: Conversation[] }>("/conversations"),
  createConversation: (title: string) =>
    request<{ conversation: Conversation }>("/conversations", { method: "POST", body: JSON.stringify({ title }) }),
  deleteConversation: (id: string) => request<void>(`/conversations/${id}`, { method: "DELETE" }),
  messages: (id: string) => request<{ messages: Message[] }>(`/conversations/${id}/messages`),
  ask: (id: string, question: string, documentIds: string[] | null) =>
    request<{ message: Message }>(`/conversations/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ question, documentIds }),
    }),
};

export function pages(start: number | null, end: number | null): string | null {
  if (start === null) return null;
  return end !== null && end !== start ? `pages ${start}–${end}` : `page ${start}`;
}
