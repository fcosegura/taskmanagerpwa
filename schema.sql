-- Cloudflare D1 Schema for Task Manager (With Multi-user and profiles)

CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  custom_statuses TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL, -- ID del usuario autenticado
  profile_id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT,
  notes TEXT,
  status TEXT NOT NULL,
  priority TEXT NOT NULL,
  category TEXT,
  ticket_number TEXT,
  date TEXT,
  end_date TEXT,
  time TEXT,
  planned_slots TEXT,
  subtasks TEXT, -- JSON string
  dependencies TEXT DEFAULT '[]', -- JSON string de ids de tareas requeridas
  hide_in_kanban_done INTEGER DEFAULT 0,
  completed_at TEXT,
  status_log TEXT,
  content_hash TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  title TEXT,
  text TEXT,
  note_type TEXT NOT NULL DEFAULT 'quick',
  x REAL,
  y REAL,
  content_hash TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  title TEXT NOT NULL,
  startDate TEXT NOT NULL,
  endDate TEXT,
  color TEXT,
  allDay INTEGER DEFAULT 1,
  startTime TEXT,
  endTime TEXT,
  recurrenceFrequency TEXT DEFAULT 'none',
  recurrenceInterval INTEGER DEFAULT 1,
  recurrenceUntil TEXT,
  recurrenceCount INTEGER,
  content_hash TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Índices para búsquedas rápidas por usuario
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_notes_user ON notes(user_id);
CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id);
CREATE INDEX IF NOT EXISTS idx_profiles_user ON profiles(user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_user_profile ON tasks(user_id, profile_id);
CREATE INDEX IF NOT EXISTS idx_notes_user_profile ON notes(user_id, profile_id);
CREATE INDEX IF NOT EXISTS idx_events_user_profile ON events(user_id, profile_id);

-- Server-side sessions (opaque token in HttpOnly cookie) and soft AI rate limits
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS ai_rate_limits (
  user_id TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0
);

-- AI metadata for board notes (field-level encrypted payloads)
CREATE TABLE IF NOT EXISTS note_ai_meta (
  note_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  content_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  summary TEXT,
  tags TEXT,
  entities TEXT,
  classification TEXT,
  task_suggestions TEXT,
  related_ids TEXT,
  dismissed TEXT,
  error_message TEXT,
  vector_schema INTEGER DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (note_id, profile_id)
);
CREATE INDEX IF NOT EXISTS idx_note_ai_meta_user_profile ON note_ai_meta(user_id, profile_id);
CREATE INDEX IF NOT EXISTS idx_note_ai_meta_status ON note_ai_meta(user_id, profile_id, status);

-- Personal access tokens for remote MCP agents (only SHA-256 hash stored)
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  profile_id TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME,
  revoked_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_hash ON mcp_tokens(token_hash);


CREATE TABLE IF NOT EXISTS mcp_oauth (
  id TEXT PRIMARY KEY REFERENCES mcp_tokens(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL, code_hash TEXT UNIQUE, access_hash TEXT UNIQUE,
  refresh_hash TEXT UNIQUE, expires INTEGER NOT NULL, refresh_expires INTEGER NOT NULL
);
