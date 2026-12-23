import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AdapterPayload } from 'oidc-provider';

/** Client and grant IDs are shown to the administrator and grant nothing by themselves; every other ID is a credential. */
const PUBLIC_IDS = new Set(['Client', 'Grant']);
const HASHED = 'sha256:';
const storedId = (model: string, id: string) => PUBLIC_IDS.has(model) ? id : HASHED + createHash('sha256').update(id).digest('hex');
/** The payload as stored: it repeats the ID as jti, and an interaction repeats its session's ID. */
function storedPayload(model: string, id: string, payload: AdapterPayload): string {
  const copy = { ...payload } as AdapterPayload & { session?: { cookie?: string } };
  if (copy.jti !== undefined) copy.jti = id;
  if (model === 'Interaction' && copy.session?.cookie) { copy.session = { ...copy.session }; delete copy.session.cookie; }
  return JSON.stringify(copy);
}

/**
 * Hashes the IDs of rows written before IDs were hashed. It looks at the rows
 * rather than a schema version, because an older image started on this
 * database (a rollback) writes plain rows again.
 */
function hashStoredIds(db: Database.Database) {
  const rows = db.prepare(`SELECT model,id,payload FROM auth_oauth WHERE model NOT IN ('Client','Grant') AND id NOT LIKE '${HASHED}%'`)
    .all() as { model: string; id: string; payload: string }[];
  if (!rows.length) return;
  // Overwrite the old values in the file instead of leaving them in free space.
  const secureDelete = db.pragma('secure_delete', { simple: true });
  db.pragma('secure_delete = ON');
  try {
    const update = db.prepare('UPDATE auth_oauth SET id=?,payload=? WHERE model=? AND id=?');
    db.transaction(() => {
      for (const row of rows) {
        const id = storedId(row.model, row.id);
        update.run(id, storedPayload(row.model, id, JSON.parse(row.payload) as AdapterPayload), row.model, row.id);
      }
    })();
  } finally { db.pragma(`secure_delete = ${secureDelete}`); }
  db.pragma('wal_checkpoint(TRUNCATE)');
}

/**
 * oidc-provider's state is stored alongside the application's persistent SQLite data.
 * Tokens, codes, sessions and interactions are stored and looked up by the SHA-256 of their ID.
 */
export function createOAuthAdapter(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_oauth (
      model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
      expires_at INTEGER, grant_id TEXT, user_code TEXT, uid TEXT,
      consumed INTEGER, PRIMARY KEY(model, id)
    );
    CREATE INDEX IF NOT EXISTS auth_oauth_grant ON auth_oauth(grant_id);
    CREATE INDEX IF NOT EXISTS auth_oauth_uid ON auth_oauth(model, uid);
    CREATE INDEX IF NOT EXISTS auth_oauth_user_code ON auth_oauth(model, user_code);
  `);
  hashStoredIds(db);

  type Row = { payload: string; expires_at: number | null; consumed: number | null };
  function decode(row: Row | undefined): AdapterPayload | undefined {
    if (!row || (row.expires_at !== null && row.expires_at <= Math.floor(Date.now() / 1000))) return undefined;
    const payload = JSON.parse(row.payload) as AdapterPayload;
    if (row.consumed !== null) payload.consumed = row.consumed;
    return payload;
  }

  return class SQLiteOAuthAdapter {
    constructor(private readonly model: string) {}

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
      const stored = storedId(this.model, id);
      db.prepare(`INSERT INTO auth_oauth(model,id,payload,expires_at,grant_id,user_code,uid,consumed)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(model,id) DO UPDATE SET
        payload=excluded.payload, expires_at=excluded.expires_at, grant_id=excluded.grant_id,
        user_code=excluded.user_code, uid=excluded.uid, consumed=excluded.consumed`).run(
        this.model, stored, storedPayload(this.model, stored, payload),
        expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : null,
        payload.grantId ?? null, payload.userCode ?? null, payload.uid ?? null, payload.consumed ?? null,
      );
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      const payload = decode(db.prepare('SELECT * FROM auth_oauth WHERE model=? AND id=?').get(this.model, storedId(this.model, id)) as Row | undefined);
      if (payload?.jti !== undefined) payload.jti = id;
      return payload;
    }

    async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
      return decode(db.prepare('SELECT * FROM auth_oauth WHERE model=? AND user_code=?').get(this.model, userCode) as Row | undefined);
    }

    /** The provider only reads sessions found this way; their jti stays the stored hash. */
    async findByUid(uid: string): Promise<AdapterPayload | undefined> {
      return decode(db.prepare('SELECT * FROM auth_oauth WHERE model=? AND uid=?').get(this.model, uid) as Row | undefined);
    }

    async consume(id: string): Promise<void> {
      db.prepare('UPDATE auth_oauth SET consumed=? WHERE model=? AND id=?').run(Math.floor(Date.now() / 1000), this.model, storedId(this.model, id));
    }

    async destroy(id: string): Promise<void> {
      db.prepare('DELETE FROM auth_oauth WHERE model=? AND id=?').run(this.model, storedId(this.model, id));
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      db.prepare('DELETE FROM auth_oauth WHERE grant_id=? OR (model=\'Grant\' AND id=?)').run(grantId, grantId);
    }
  };
}
