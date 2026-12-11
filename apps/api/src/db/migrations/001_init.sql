-- {{DIMS}} is replaced with EMBEDDING_DIMS at migration time.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Role used for every user-scoped transaction (SET LOCAL ROLE docchat_app).
-- It is not a superuser and not the table owner, so Row-Level Security always applies to it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'docchat_app') THEN
    CREATE ROLE docchat_app NOLOGIN;
  END IF;
END $$;
GRANT docchat_app TO CURRENT_USER;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title              text NOT NULL,
  -- Normalised filename: uploading the same name again creates a new version.
  name_key           text NOT NULL,
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name_key)
);

CREATE TYPE version_status AS ENUM ('queued', 'processing', 'ready', 'failed');

CREATE TABLE document_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_no   int  NOT NULL,
  filename     text NOT NULL,
  mime_type    text NOT NULL,
  size_bytes   int  NOT NULL,
  sha256       text NOT NULL,
  status       version_status NOT NULL DEFAULT 'queued',
  error        text,
  page_count   int,
  chunk_count  int,
  warnings     jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Raw upload bytes. Kept only until ingestion finishes, then set to NULL (data minimisation).
  raw          bytea,
  created_at   timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (document_id, version_no)
);
CREATE INDEX document_versions_status_idx ON document_versions (status) WHERE status IN ('queued', 'processing');

ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES document_versions(id) ON DELETE SET NULL;

CREATE TABLE chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id  uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ordinal     int  NOT NULL,
  page_start  int,
  page_end    int,
  page_offsets jsonb NOT NULL DEFAULT '[]'::jsonb,
  heading     text,
  is_table    boolean NOT NULL DEFAULT false,
  content     text NOT NULL,
  embedding   vector({{DIMS}}) NOT NULL,
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading, '') || ' ' || content)) STORED
);
-- Exact (not approximate) vector search within one user's current versions: see README "Retrieval".
CREATE INDEX chunks_user_version_idx ON chunks (user_id, version_id);
CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);

CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations (user_id, created_at DESC);

CREATE TYPE message_role AS ENUM ('user', 'assistant');
CREATE TYPE message_status AS ENUM ('ok', 'not_found', 'redacted', 'error');

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            message_role NOT NULL,
  content         text NOT NULL,
  status          message_status NOT NULL DEFAULT 'ok',
  meta            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);

CREATE TABLE citations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id     uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'cited': verified support for the answer. 'related': closest passages shown when we couldn't answer.
  kind           text NOT NULL DEFAULT 'cited' CHECK (kind IN ('cited', 'related')),
  n              int  NOT NULL,
  -- Nullable: a superseded version / deleted chunk leaves the citation marked as outdated.
  document_id    uuid REFERENCES documents(id) ON DELETE SET NULL,
  version_id     uuid REFERENCES document_versions(id) ON DELETE SET NULL,
  chunk_id       uuid REFERENCES chunks(id) ON DELETE SET NULL,
  document_title text NOT NULL,
  version_no     int  NOT NULL,
  page_start     int,
  page_end       int,
  quote          text NOT NULL
);
CREATE INDEX citations_message_idx ON citations (message_id);
CREATE INDEX citations_document_idx ON citations (document_id);

-- ---------------------------------------------------------------------------
-- Row-Level Security: a second, independent wall between users.
-- Every user-scoped request runs as docchat_app with app.user_id set for the transaction.
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO docchat_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON documents, document_versions, chunks, conversations, messages, citations TO docchat_app;
GRANT SELECT ON users TO docchat_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents', 'document_versions', 'chunks', 'conversations', 'messages', 'citations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY owner_only ON %I FOR ALL TO docchat_app
         USING (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)
         WITH CHECK (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY self_only ON users FOR SELECT TO docchat_app
  USING (id = nullif(current_setting('app.user_id', true), '')::uuid);
