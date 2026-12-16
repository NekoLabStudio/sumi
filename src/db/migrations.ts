import { backfillWebsites, repairAtmosphereLinks } from "../following/websites.js";
import { renderMarkdown } from "../content/markdown.js";
import type { Database } from "../ports/index.js";

export interface Migration {
  id: string;
  statements: string[];
  /** Idempotent data work that can resume before recording the migration. */
  backfill?: (db: Database) => Promise<void>;
}

export const MIGRATIONS: Migration[] = [
  {
    id: "0001_initial",
    statements: [
      `CREATE TABLE IF NOT EXISTS _migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS site_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        author TEXT NOT NULL,
        description TEXT,
        lang TEXT NOT NULL DEFAULT 'en',
        timezone TEXT NOT NULL DEFAULT 'UTC',
        avatar TEXT,
        navigation_json TEXT NOT NULL DEFAULT '[]',
        social_json TEXT NOT NULL DEFAULT '[]',
        posts_per_page INTEGER NOT NULL DEFAULT 20,
        url_style TEXT NOT NULL DEFAULT 'dated',
        theme_id TEXT NOT NULL DEFAULT 'editorial',
        theme_settings_json TEXT NOT NULL DEFAULT '{}',
        features_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'post',
        slug TEXT NOT NULL,
        url_path TEXT NOT NULL UNIQUE,
        title TEXT,
        markdown TEXT NOT NULL,
        html TEXT NOT NULL,
        excerpt_html TEXT,
        has_more INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'published',
        published_at TEXT,
        updated_at TEXT NOT NULL,
        categories_json TEXT NOT NULL DEFAULT '[]',
        photos_json TEXT NOT NULL DEFAULT '[]',
        syndication_json TEXT NOT NULL DEFAULT '{}',
        meta_json TEXT NOT NULL DEFAULT '{}'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_posts_kind_status_published
        ON posts (kind, status, published_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_posts_kind_slug
        ON posts (kind, slug)`,
      `CREATE TABLE IF NOT EXISTS media (
        id TEXT PRIMARY KEY,
        r2_key TEXT NOT NULL UNIQUE,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        alt TEXT,
        variants_json TEXT NOT NULL DEFAULT '{}',
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS themes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'custom',
        manifest_json TEXT NOT NULL,
        files_json TEXT NOT NULL,
        github_repo TEXT,
        github_branch TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        client_id TEXT,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scopes TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        transports_json TEXT NOT NULL DEFAULT '[]',
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_challenges (
        id TEXT PRIMARY KEY,
        challenge TEXT NOT NULL,
        kind TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        run_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_jobs_status_run_at
        ON jobs (status, run_at)`,
    ],
  },
  {
    id: "0002_v3_media_social_federation_pds",
    statements: [
      `ALTER TABLE posts ADD COLUMN videos_json TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE posts ADD COLUMN poster TEXT`,
      `ALTER TABLE site_settings ADD COLUMN syndication_config_json TEXT NOT NULL DEFAULT '{}'`,
      `ALTER TABLE site_settings ADD COLUMN activitypub_config_json TEXT NOT NULL DEFAULT '{}'`,
      `ALTER TABLE site_settings ADD COLUMN pds_config_json TEXT NOT NULL DEFAULT '{}'`,

      `CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_kv_store_expires_at ON kv_store (expires_at)`,

      `CREATE TABLE IF NOT EXISTS webmentions (
        id TEXT PRIMARY KEY,
        post_id TEXT,
        target_url TEXT NOT NULL,
        source_url TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'mention',
        author_name TEXT,
        author_url TEXT,
        author_photo TEXT,
        content_text TEXT,
        content_html TEXT,
        published_at TEXT,
        status TEXT NOT NULL DEFAULT 'approved',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (target_url, source_url)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_webmentions_target ON webmentions (target_url, status)`,
      `CREATE INDEX IF NOT EXISTS idx_webmentions_post ON webmentions (post_id, status)`,

      `CREATE TABLE IF NOT EXISTS activitypub_keys (
        actor_handle TEXT NOT NULL,
        key_type TEXT NOT NULL,
        public_jwk TEXT NOT NULL,
        private_jwk TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (actor_handle, key_type)
      )`,
      `CREATE TABLE IF NOT EXISTS activitypub_followers (
        actor_uri TEXT PRIMARY KEY,
        inbox_uri TEXT NOT NULL,
        shared_inbox_uri TEXT,
        handle TEXT,
        name TEXT,
        avatar TEXT,
        accepted_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS activitypub_objects (
        post_id TEXT PRIMARY KEY,
        object_uri TEXT NOT NULL UNIQUE,
        published_at TEXT NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS pds_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        did TEXT NOT NULL,
        handle TEXT NOT NULL,
        signing_key_jwk TEXT NOT NULL,
        rotation_key_jwk TEXT,
        rev TEXT,
        commit_cid TEXT,
        head_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pds_blocks (
        cid TEXT PRIMARY KEY,
        bytes BLOB NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pds_records (
        collection TEXT NOT NULL,
        rkey TEXT NOT NULL,
        cid TEXT NOT NULL,
        value_json TEXT NOT NULL,
        post_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (collection, rkey)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_pds_records_post ON pds_records (post_id)`,
      `CREATE TABLE IF NOT EXISTS pds_firehose_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        rev TEXT NOT NULL,
        commit_cid TEXT NOT NULL,
        frame BLOB NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pds_blobs (
        cid TEXT PRIMARY KEY,
        media_key TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pds_sessions (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        did TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pds_oauth_par (
        request_uri TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        params_json TEXT NOT NULL,
        dpop_jkt TEXT,
        expires_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pds_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        dpop_jkt TEXT,
        did TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS pds_oauth_tokens (
        token_hash TEXT PRIMARY KEY,
        token_kind TEXT NOT NULL,
        client_id TEXT NOT NULL,
        did TEXT NOT NULL,
        scope TEXT NOT NULL,
        dpop_jkt TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: "0003_following",
    statements: [
      `CREATE TABLE IF NOT EXISTS following (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        handle TEXT,
        display_name TEXT,
        profile_url TEXT,
        site_url TEXT,
        feed_url TEXT,
        inbox_uri TEXT,
        activity_id TEXT,
        rkey TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'api',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (kind, target_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_following_updated ON following (updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_following_site_url ON following (site_url)`,
    ],
  },
  {
    id: "0004_collections_lenses_and_categories",
    statements: [
      `ALTER TABLE site_settings ADD COLUMN categories_json TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE following ADD COLUMN role TEXT NOT NULL DEFAULT 'standalone'`,
      `CREATE INDEX IF NOT EXISTS idx_following_role ON following (role)`,

      `CREATE TABLE IF NOT EXISTS reader_lenses (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source_feed_urls_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        paused INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS collections (
        name TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        path TEXT,
        visibility TEXT NOT NULL DEFAULT 'public',
        navigation INTEGER NOT NULL DEFAULT 1,
        layout TEXT NOT NULL DEFAULT 'list',
        group_by TEXT,
        sort_by TEXT,
        sort_order TEXT NOT NULL DEFAULT 'asc',
        fields_json TEXT NOT NULL DEFAULT '[]',
        reservations_enabled INTEGER NOT NULL DEFAULT 0,
        default_reveal_date TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS collection_items (
        id TEXT PRIMARY KEY,
        collection_name TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        fields_json TEXT NOT NULL DEFAULT '{}',
        markdown TEXT NOT NULL DEFAULT '',
        html TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'published',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (collection_name, slug)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_collection_items_collection ON collection_items (collection_name, status)`,

      `CREATE TABLE IF NOT EXISTS collection_reservations (
        id TEXT PRIMARY KEY,
        collection_name TEXT NOT NULL,
        item_slug TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT,
        reveal_at TEXT,
        cancel_token_hash TEXT NOT NULL,
        reserved_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_collection_reservations_item ON collection_reservations (collection_name, item_slug)`,
    ],
  },
  {
    id: "0004_owner_auth_totp_recovery",
    statements: [
      `CREATE TABLE IF NOT EXISTS owner_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT,
        password_hash TEXT,
        totp_secret TEXT,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        totp_last_step INTEGER,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS recovery_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS recovery_tokens (
        token_hash TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_rate_limits (
        key TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL DEFAULT 0,
        window_started_at TEXT NOT NULL,
        locked_until TEXT
      )`,
    ],
  },
  {
    id: "0005_syndication_credentials",
    statements: [
      `CREATE TABLE IF NOT EXISTS syndication_credentials (
        provider TEXT PRIMARY KEY,
        credentials_json TEXT NOT NULL,
        account_label TEXT,
        connected_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: "0006_github_and_backups",
    statements: [
      `ALTER TABLE themes ADD COLUMN github_path TEXT`,
      `ALTER TABLE themes ADD COLUMN github_commit_sha TEXT`,
      `ALTER TABLE themes ADD COLUMN github_auto_update INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE themes ADD COLUMN github_last_checked_at TEXT`,
      `ALTER TABLE themes ADD COLUMN github_last_error TEXT`,
      `CREATE TABLE IF NOT EXISTS github_connection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        token_expires_at TEXT,
        refresh_token_expires_at TEXT,
        client_id TEXT,
        app_slug TEXT,
        auth_kind TEXT NOT NULL DEFAULT 'pat',
        account_login TEXT,
        account_name TEXT,
        account_avatar TEXT,
        connected_at TEXT NOT NULL,
        refreshed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS backup_encryption (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key_jwk TEXT NOT NULL,
        key_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS backup_targets (
        provider TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        cadence TEXT NOT NULL DEFAULT 'daily',
        interval_hours INTEGER NOT NULL DEFAULT 24,
        schedule_hour INTEGER NOT NULL DEFAULT 3,
        schedule_day INTEGER NOT NULL DEFAULT 0,
        retention_mode TEXT NOT NULL DEFAULT 'count',
        retention_value INTEGER NOT NULL DEFAULT 30,
        include_credentials INTEGER NOT NULL DEFAULT 0,
        config_json TEXT NOT NULL DEFAULT '{}',
        last_backup_at TEXT,
        last_snapshot_id TEXT,
        last_status TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: "0007_theme_files",
    statements: [
      `ALTER TABLE themes ADD COLUMN version_hash TEXT`,
      `CREATE TABLE IF NOT EXISTS theme_files (
        theme_id TEXT NOT NULL,
        path TEXT NOT NULL,
        storage_key TEXT,
        body TEXT,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (theme_id, path)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_theme_files_theme ON theme_files(theme_id)`,
    ],
  },
  {
    id: "0008_following_blogroll",
    statements: [
      `ALTER TABLE following ADD COLUMN in_blogroll INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    id: "0009_webmentions_threading_and_provider",
    statements: [
      `ALTER TABLE webmentions ADD COLUMN parent_source_url TEXT`,
      `ALTER TABLE webmentions ADD COLUMN source_provider TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_webmentions_target_provider ON webmentions (target_url, source_provider)`,
    ],
  },
  {
    id: "0010_webmentions_remote_object_uri",
    statements: [
      `ALTER TABLE webmentions ADD COLUMN remote_object_uri TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_webmentions_remote_object_uri ON webmentions (remote_object_uri)`,
    ],
  },
  {
    id: "0011_backup_owner_credentials_and_schedule_repair",
    statements: [
      `ALTER TABLE backup_targets ADD COLUMN include_owner_credentials INTEGER NOT NULL DEFAULT 0`,
      // Preserve the scope of previously configured backups.
      `UPDATE backup_targets SET include_owner_credentials = include_credentials`,
      `UPDATE posts SET status = 'draft' WHERE status = 'scheduled' AND published_at IS NULL`,
    ],
  },
  {
    id: "0012_v2_import",
    statements: [
      `ALTER TABLE site_settings ADD COLUMN feed_limit INTEGER NOT NULL DEFAULT 30`,
      `ALTER TABLE media ADD COLUMN imported INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    id: "0013_markdown_line_breaks",
    statements: [],
    backfill: refreshMarkdownHtml,
  },
  {
    id: "0014_following_import_decision",
    statements: [
      `ALTER TABLE following ADD COLUMN import_decision TEXT`,
      `CREATE TRIGGER following_reset_import_decision AFTER UPDATE OF feed_url, target_id ON following
       WHEN OLD.feed_url IS NOT NEW.feed_url OR OLD.target_id IS NOT NEW.target_id
       BEGIN UPDATE following SET import_decision = NULL WHERE id = NEW.id; END`,
    ],
  },
  {
    id: "0015_automatic_reader_imports",
    statements: [
      `UPDATE following SET import_decision = NULL WHERE import_decision = 'keep'`,
    ],
  },
  {
    id: "0016_website_discovery",
    statements: [
      "CREATE TABLE website_discovery (website_id TEXT NOT NULL, actor_id TEXT NOT NULL, PRIMARY KEY (website_id, actor_id))",
      "CREATE INDEX website_discovery_actor ON website_discovery (actor_id)",
      `CREATE TRIGGER clear_website_discovery AFTER DELETE ON following
       BEGIN DELETE FROM website_discovery WHERE website_id = OLD.id OR actor_id = OLD.id; END`
    ],
  },
  { id: "0017_website_follows", statements: [], backfill: backfillWebsites },
  {
    id: "0018_follow_delivery",
    statements: [
      `CREATE TABLE follow_delivery (
         follow_id TEXT NOT NULL, activity_id TEXT NOT NULL, stage TEXT NOT NULL,
         recorded_at TEXT NOT NULL, http_status INTEGER, retry_at TEXT,
         PRIMARY KEY (follow_id, stage)
       )`,
      `CREATE TRIGGER clear_follow_delivery AFTER DELETE ON following
       BEGIN DELETE FROM follow_delivery WHERE follow_id = OLD.id; END`
    ],
  },
  { id: "0019_atmosphere_website_links", statements: [], backfill: repairAtmosphereLinks },
];

// Refresh derived HTML only. Editing through the publishing API would change
// timestamps and could send updates to followers for every archived post.
async function refreshMarkdownHtml(db: Database): Promise<void> {
  for (const table of ["posts", "collection_items"] as const) {
    let cursor = "";
    for (;;) {
      const rows = await db.query<{ id: string; markdown: string }>(
        `SELECT id, markdown FROM ${table}
         WHERE id > ? AND instr(markdown, char(10)) > 0 ORDER BY id LIMIT 32`,
        [cursor]
      );
      if (!rows.length) break;
      await db.batch(rows.map(({ id, markdown }) => {
        const { html, excerptHtml, hasMore } = renderMarkdown(markdown);
        return table === "posts"
          ? {
              sql: "UPDATE posts SET html = ?, excerpt_html = ?, has_more = ? WHERE id = ? AND markdown = ?",
              params: [html, excerptHtml, hasMore ? 1 : 0, id, markdown],
            }
          : {
              sql: "UPDATE collection_items SET html = ? WHERE id = ? AND markdown = ?",
              params: [html, id, markdown],
            };
      }));
      cursor = rows[rows.length - 1]!.id;
    }
  }
}

export interface MigrationResult {
  applied: string[];
  current: string | null;
}

const migratedDatabases = new WeakSet<Database>();

export function resetMigrationCache(db?: Database): void {
  if (db) {
    migratedDatabases.delete(db);
  }
}

export async function ensureMigrated(db: Database): Promise<void> {
  if (migratedDatabases.has(db)) return;
  await runMigrations(db);
  migratedDatabases.add(db);
}

export async function runMigrations(db: Database): Promise<MigrationResult> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`
  );

  const existing = await db.query<{ id: string }>("SELECT id FROM _migrations ORDER BY id ASC");
  const appliedSet = new Set(existing.map((row) => row.id));
  const newlyApplied: string[] = [];

  for (const migration of MIGRATIONS) {
    if (appliedSet.has(migration.id)) continue;
    if (migration.backfill) await migration.backfill(db);
    const now = new Date().toISOString();
    await db.batch([
      ...migration.statements.map((sql) => ({ sql })),
      {
        sql: "INSERT OR IGNORE INTO _migrations (id, applied_at) VALUES (?, ?)",
        params: [migration.id, now],
      },
    ]);
    newlyApplied.push(migration.id);
    appliedSet.add(migration.id);
  }

  migratedDatabases.add(db);
  const last = MIGRATIONS[MIGRATIONS.length - 1]?.id ?? null;
  return { applied: newlyApplied, current: last };
}
