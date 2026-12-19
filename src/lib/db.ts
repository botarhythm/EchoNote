import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { Session, SessionMeta, SessionStatus, Utterance, SessionSummary, ClientSettings } from './types';

let pool: Pool | null = null;

function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
    });
  }
  return pool;
}

export async function initDb(): Promise<void> {
  const p = getPool();
  await p.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      client_name TEXT NOT NULL,
      session_date TEXT NOT NULL,
      memo TEXT,
      mime_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      transcript_json TEXT,
      summary_json TEXT,
      error_message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      processed_at TIMESTAMPTZ
    )
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS shares (
      token TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  // マイグレーション
  await p.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS progress_message TEXT`);
  await p.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS content_hash TEXT`);
  await p.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS duplicate_of TEXT`);
  // 外部の係（Pi）が引き受けた時刻。長く戻らなければ引き受け直せるようにする
  await p.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS worker_claimed_at TIMESTAMPTZ`);
  // 引き受けごとの印。渡し直したあとに、前の係の古い書き込みを受け付けないため
  await p.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS worker_claim_id TEXT`);
  await p.query(`CREATE INDEX IF NOT EXISTS sessions_content_hash_idx ON sessions(content_hash)`);
  await p.query(`ALTER TABLE shares ADD COLUMN IF NOT EXISTS masked_terms TEXT`);
  await p.query(`ALTER TABLE shares ADD COLUMN IF NOT EXISTS anonymized_summary_json TEXT`);
  await p.query(`ALTER TABLE shares ADD COLUMN IF NOT EXISTS anonymized_transcript_json TEXT`);

  // クライアント設定テーブル
  await p.query(`
    CREATE TABLE IF NOT EXISTS client_settings (
      client_name TEXT PRIMARY KEY,
      notes TEXT NOT NULL DEFAULT '',
      speaker_a_name TEXT NOT NULL DEFAULT 'もっちゃん',
      speaker_b_name TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // 録音チャンクテーブル（外部アプリから分割アップロードされた録音の中間管理）
  await p.query(`
    CREATE TABLE IF NOT EXISTS recording_chunks (
      group_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      drive_file_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      is_final BOOLEAN NOT NULL DEFAULT FALSE,
      client_name TEXT,
      session_date TEXT,
      memo TEXT,
      source TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      merged_at TIMESTAMPTZ,
      PRIMARY KEY (group_id, chunk_index)
    )
  `);
  await p.query(`CREATE INDEX IF NOT EXISTS recording_chunks_group_idx ON recording_chunks(group_id)`);

  // ブランド設定テーブル（インスタンスごとに1行のみ。id=1 で固定）
  await p.query(`
    CREATE TABLE IF NOT EXISTS brand_settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      name TEXT NOT NULL DEFAULT '',
      short_name TEXT NOT NULL DEFAULT '',
      host_name TEXT NOT NULL DEFAULT '',
      host_full_name TEXT NOT NULL DEFAULT '',
      host_keywords TEXT NOT NULL DEFAULT '',
      philosophy TEXT NOT NULL DEFAULT '',
      approach TEXT NOT NULL DEFAULT '',
      host_strength TEXT NOT NULL DEFAULT '',
      session_flow TEXT NOT NULL DEFAULT '',
      mode_label TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT brand_settings_singleton CHECK (id = 1)
    )
  `);

  // 起動時: 前回のサーバー再起動で中断されたセッションをリセット。
  // 外部の係（AI_WORKER=external）のときは、処理待ちと係が引き受け中のものは外の待ち行列なので残す
  // （係が戻らなければ claim が 3 時間で渡し直す）。
  const external = process.env.AI_WORKER === 'external';
  const stuckResult = await p.query(
    `UPDATE sessions
     SET status = 'error',
         error_message = 'サーバー再起動により処理が中断されました。再処理してください。',
         progress_message = ''
     WHERE status IN ('pending', 'transcribing', 'summarizing')
       AND NOT ($1 AND (status = 'pending' OR worker_claim_id IS NOT NULL))
     RETURNING id`,
    [external]
  );
  if (stuckResult.rowCount && stuckResult.rowCount > 0) {
    const ids = stuckResult.rows.map((r: { id: string }) => r.id).join(', ');
    console.log(`[EchoNote] 中断セッションをリセット: ${ids}`);
  }
}

interface SessionRow {
  id: string;
  filename: string;
  client_name: string;
  session_date: string;
  memo: string | null;
  mime_type: string;
  status: string;
  transcript_json: string | null;
  summary_json: string | null;
  error_message: string | null;
  progress_message: string | null;
  content_hash: string | null;
  duplicate_of: string | null;
  created_at: string;
  processed_at: string | null;
}

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id,
    meta: {
      date: row.session_date,
      clientName: row.client_name,
      memo: row.memo || undefined,
      originalFilename: row.filename,
      driveFileId: row.id,
      mimeType: row.mime_type,
    },
    status: row.status as SessionStatus,
    transcript: row.transcript_json
      ? (JSON.parse(row.transcript_json) as Utterance[])
      : undefined,
    summary: row.summary_json
      ? (JSON.parse(row.summary_json) as SessionSummary)
      : undefined,
    error: row.error_message || undefined,
    processedAt: row.processed_at || undefined,
    progressMessage: row.progress_message || undefined,
    createdAt: row.created_at || undefined,
    contentHash: row.content_hash || undefined,
    duplicateOf: row.duplicate_of || undefined,
  };
}

export async function updateProgress(id: string, message: string): Promise<void> {
  const p = getPool();
  await p.query('UPDATE sessions SET progress_message = $1 WHERE id = $2', [message, id]);
}

/** チャンク完了ごとに中間トランスクリプトをDBへ保存（サーバー再起動時に復元可能） */
export async function savePartialTranscript(id: string, utterances: Utterance[]): Promise<void> {
  const p = getPool();
  await p.query('UPDATE sessions SET transcript_json = $1 WHERE id = $2', [
    JSON.stringify(utterances),
    id,
  ]);
}

export async function upsertSession(session: Partial<Session> & { id: string }): Promise<void> {
  const p = getPool();
  const existing = await p.query('SELECT id FROM sessions WHERE id = $1', [session.id]);

  if (existing.rows.length > 0) {
    const sets: string[] = [];
    const vals: unknown[] = [];
    let idx = 1;

    if (session.status) {
      sets.push(`status = $${idx++}`);
      vals.push(session.status);
    }
    if (session.transcript) {
      sets.push(`transcript_json = $${idx++}`);
      vals.push(JSON.stringify(session.transcript));
    }
    if (session.summary) {
      sets.push(`summary_json = $${idx++}`);
      vals.push(JSON.stringify(session.summary));
    }
    if (session.meta) {
      sets.push(`filename = $${idx++}`);
      vals.push(session.meta.originalFilename);
      sets.push(`client_name = $${idx++}`);
      vals.push(session.meta.clientName);
      sets.push(`session_date = $${idx++}`);
      vals.push(session.meta.date);
    }
    if (session.error !== undefined) {
      sets.push(`error_message = $${idx++}`);
      vals.push(session.error || null);
    }
    if (session.contentHash !== undefined) {
      sets.push(`content_hash = $${idx++}`);
      vals.push(session.contentHash || null);
    }
    if (session.duplicateOf !== undefined) {
      sets.push(`duplicate_of = $${idx++}`);
      vals.push(session.duplicateOf || null);
    }
    if (session.processedAt) {
      sets.push(`processed_at = $${idx++}`);
      vals.push(session.processedAt);
    }

    if (sets.length > 0) {
      vals.push(session.id);
      await p.query(
        `UPDATE sessions SET ${sets.join(', ')} WHERE id = $${idx}`,
        vals
      );
    }
  } else if (session.meta) {
    await p.query(
      `INSERT INTO sessions (id, filename, client_name, session_date, memo, mime_type, status, content_hash, duplicate_of)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        session.id,
        session.meta.originalFilename,
        session.meta.clientName,
        session.meta.date,
        session.meta.memo || null,
        session.meta.mimeType,
        session.status || 'pending',
        session.contentHash || null,
        session.duplicateOf || null,
      ]
    );
  }
}

/**
 * 新規セッションをアトミックに登録する（重複処理ガードの要）。
 * INSERT ... ON CONFLICT (id) DO NOTHING により、複数プロセス/並行ポーリングが
 * 同じ Drive ファイルを同時に拾っても、行を作れたインスタンスだけが true を受け取る。
 * @returns この呼び出しが実際に行を作成できたら true（＝処理担当）。既に存在すれば false。
 */
export async function insertSessionIfAbsent(
  session: Partial<Session> & { id: string; meta: SessionMeta }
): Promise<boolean> {
  const p = getPool();
  const res = await p.query(
    `INSERT INTO sessions (id, filename, client_name, session_date, memo, mime_type, status, content_hash, duplicate_of)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [
      session.id,
      session.meta.originalFilename,
      session.meta.clientName,
      session.meta.date,
      session.meta.memo || null,
      session.meta.mimeType,
      session.status || 'pending',
      session.contentHash || null,
      session.duplicateOf || null,
    ]
  );
  return (res.rowCount ?? 0) > 0;
}

/** content_hash 未設定のセッションID一覧（バックフィル対象）。duplicate は対象外。 */
export async function getSessionIdsWithoutHash(): Promise<string[]> {
  const p = getPool();
  const res = await p.query(
    `SELECT id FROM sessions WHERE content_hash IS NULL AND status != 'duplicate'`
  );
  return (res.rows as { id: string }[]).map((r) => r.id);
}

/** content_hash のみを更新する（バックフィル用） */
export async function setContentHash(id: string, hash: string): Promise<void> {
  const p = getPool();
  await p.query(`UPDATE sessions SET content_hash = $2 WHERE id = $1`, [id, hash]);
}

/**
 * 同一内容（content_hash 一致）の「元」セッションを1件返す。
 * status が 'duplicate'（重複マーク済み）と 'error'（失敗し再取り込みの余地あり）は
 * 除外する — 失敗した録音の再アップロードは重複扱いせず、改めて処理させたいため。
 * 最初に取り込まれたものを元とみなす（created_at 昇順）。
 */
export async function findOriginalSessionByHash(hash: string): Promise<Session | null> {
  if (!hash) return null;
  const p = getPool();
  const res = await p.query(
    `SELECT id, filename, client_name, session_date, memo, mime_type, status,
            summary_json, error_message, progress_message, content_hash, duplicate_of,
            created_at, processed_at
     FROM sessions
     WHERE content_hash = $1 AND status NOT IN ('duplicate', 'error')
     ORDER BY created_at ASC
     LIMIT 1`,
    [hash]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0] as Omit<SessionRow, 'transcript_json'>;
  return rowToSession({ ...row, transcript_json: null });
}

export async function getSession(id: string): Promise<Session | null> {
  const p = getPool();
  const res = await p.query('SELECT * FROM sessions WHERE id = $1', [id]);
  return res.rows.length > 0 ? rowToSession(res.rows[0] as SessionRow) : null;
}

/**
 * 詳細ページ用: transcript_json を除外して取得（書き起こしは別エンドポイントで取る）。
 * 1時間超のセッションでは transcript JSON が数MBになるため、毎回返すと体感が悪化する。
 */
export async function getSessionLite(id: string): Promise<Session | null> {
  const p = getPool();
  const res = await p.query(
    `SELECT id, filename, client_name, session_date, memo, mime_type, status,
            summary_json, error_message, progress_message, content_hash, duplicate_of,
            created_at, processed_at
     FROM sessions WHERE id = $1`,
    [id]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0] as Omit<SessionRow, 'transcript_json'>;
  return rowToSession({ ...row, transcript_json: null });
}

/** transcript_json のみを取得 */
export async function getSessionTranscript(id: string): Promise<Utterance[] | null> {
  const p = getPool();
  const res = await p.query('SELECT transcript_json FROM sessions WHERE id = $1', [id]);
  if (res.rows.length === 0) return null;
  const json = (res.rows[0] as { transcript_json: string | null }).transcript_json;
  return json ? (JSON.parse(json) as Utterance[]) : null;
}

/**
 * 時系列順 ORDER BY 句。
 * - session_date が有効な YYYY-MM-DD の場合は date_priority=0 で日付降順
 * - '不明' など不正な値は date_priority=1 で末尾に回し、created_at 降順で並べる
 * - 同一日付の場合は created_at で安定ソート
 * AI が推測した session_date が信頼できない場合でも、登録時刻ベースで時系列が保たれる。
 */
const ORDER_BY_CHRONOLOGICAL = `
  ORDER BY
    CASE WHEN session_date ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN 0 ELSE 1 END,
    session_date DESC,
    created_at DESC
`;

export async function getAllSessions(): Promise<Session[]> {
  const p = getPool();
  const res = await p.query(`SELECT * FROM sessions ${ORDER_BY_CHRONOLOGICAL}`);
  return (res.rows as SessionRow[]).map(rowToSession);
}

/**
 * 一覧表示用：transcript_json を除外して取得（書き起こしは詳細ページでのみ必要）。
 * 大量の発話を含む transcript を毎回ロードすると一覧APIが重くなるため。
 */
export async function getAllSessionsLite(): Promise<Session[]> {
  const p = getPool();
  const res = await p.query(
    `SELECT id, filename, client_name, session_date, memo, mime_type, status,
            summary_json, error_message, progress_message, content_hash, duplicate_of,
            created_at, processed_at
     FROM sessions
     ${ORDER_BY_CHRONOLOGICAL}`
  );
  return (res.rows as Omit<SessionRow, 'transcript_json'>[]).map((row) =>
    rowToSession({ ...row, transcript_json: null })
  );
}

/**
 * 契約トピックを含む完了セッションを新しい順で返す（IS請求論拠の同期用）。
 * summary_json のテキストマッチで粗く絞り、パース後に contractTopics 非空で確定判定する。
 */
export async function getSessionsWithContractTopics(opts?: {
  since?: string; // "YYYY-MM-DD"（processed_at がこの日以降のみ）
  limit?: number;
}): Promise<Session[]> {
  const p = getPool();
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const params: unknown[] = [];
  let sinceClause = '';
  if (opts?.since && /^\d{4}-\d{2}-\d{2}$/.test(opts.since)) {
    params.push(opts.since);
    sinceClause = `AND processed_at >= $${params.length}::date`;
  }
  const res = await p.query(
    `SELECT * FROM sessions
     WHERE status = 'done'
       AND summary_json IS NOT NULL
       AND summary_json LIKE '%"contractTopics"%'
       ${sinceClause}
     ORDER BY processed_at DESC
     LIMIT ${limit}`,
    params
  );
  return (res.rows as SessionRow[])
    .map(rowToSession)
    .filter((s) => (s.summary?.contractTopics?.length ?? 0) > 0);
}

/** クライアント名でフィルタし、完了済みセッションを日付昇順で返す（クロス分析用） */
export async function getSessionsByClient(clientName: string): Promise<Session[]> {
  const p = getPool();
  const res = await p.query(
    `SELECT * FROM sessions
     WHERE client_name = $1 AND status = 'done' AND summary_json IS NOT NULL
     ORDER BY session_date ASC, created_at ASC`,
    [clientName]
  );
  return (res.rows as SessionRow[]).map(rowToSession);
}

/**
 * 外部の係（Pi）に、処理待ちのセッションを 1 件渡す（古い順）。
 * 渡したら status を transcribing にし、引き受けた時刻を残す。
 * 引き受けたまま staleHours 以上戻らないもの（係が落ちた）は、もう一度渡す。
 * FOR UPDATE SKIP LOCKED で、係が 2 つ動いても同じものを渡さない。
 */
export async function claimNextPendingSession(
  staleHours = 3
): Promise<{ session: Session; claimId: string } | null> {
  const p = getPool();
  const res = await p.query(
    `UPDATE sessions SET status = 'transcribing', worker_claimed_at = NOW(), worker_claim_id = $2,
            progress_message = '🛰️ Pi が引き受けました', error_message = NULL
      WHERE id = (
        SELECT id FROM sessions
         WHERE status = 'pending'
            OR (status IN ('transcribing', 'summarizing')
                AND worker_claimed_at IS NOT NULL
                AND worker_claimed_at < NOW() - ($1 || ' hours')::interval)
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
      RETURNING id, worker_claim_id`,
    [String(staleHours), randomUUID()]
  );
  const id = res.rows[0]?.id as string | undefined;
  if (!id) return null;
  const s = await getSession(id);
  return s ? { session: s, claimId: res.rows[0].worker_claim_id as string } : null;
}

/** 係の書き込みが、いまの引き受け（claimId）のものか。渡し直されたあとの古い係なら false。 */
export async function isCurrentClaim(id: string, claimId: string | null): Promise<boolean> {
  if (!claimId) return false;
  const p = getPool();
  const res = await p.query(
    `SELECT 1 FROM sessions WHERE id = $1 AND worker_claim_id = $2
        AND status IN ('transcribing', 'summarizing')`,
    [id, claimId]
  );
  return (res.rowCount ?? 0) > 0;
}

/** 外部の係が引き受けた印を消す（再処理で処理待ちに戻すとき）。 */
export async function clearWorkerClaim(id: string): Promise<void> {
  const p = getPool();
  await p.query('UPDATE sessions SET worker_claimed_at = NULL, worker_claim_id = NULL WHERE id = $1', [id]);
}

export async function updateStatus(
  id: string,
  status: SessionStatus,
  data?: Partial<Session>
): Promise<void> {
  await upsertSession({ id, status, ...data });
}

export async function createShare(
  sessionId: string,
  privacy?: {
    maskedTerms: string[];
    anonymizedSummaryJson: string;
    anonymizedTranscriptJson: string;
  }
): Promise<string> {
  const p = getPool();
  const { randomBytes } = await import('crypto');
  const token = randomBytes(16).toString('hex');

  if (privacy) {
    await p.query(
      `INSERT INTO shares (token, session_id, masked_terms, anonymized_summary_json, anonymized_transcript_json)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        token,
        sessionId,
        JSON.stringify(privacy.maskedTerms),
        privacy.anonymizedSummaryJson,
        privacy.anonymizedTranscriptJson,
      ]
    );
  } else {
    await p.query('INSERT INTO shares (token, session_id) VALUES ($1, $2)', [token, sessionId]);
  }

  return token;
}

export interface ShareData {
  session: Session;
  isAnonymized: boolean;
  maskedTerms?: string[];
}

export async function getShareData(token: string): Promise<ShareData | null> {
  const p = getPool();
  const res = await p.query(
    `SELECT s.*, sh.masked_terms, sh.anonymized_summary_json, sh.anonymized_transcript_json
     FROM sessions s JOIN shares sh ON s.id = sh.session_id WHERE sh.token = $1`,
    [token]
  );
  if (res.rows.length === 0) return null;

  const row = res.rows[0] as SessionRow & {
    masked_terms: string | null;
    anonymized_summary_json: string | null;
    anonymized_transcript_json: string | null;
  };
  const session = rowToSession(row);

  if (row.anonymized_summary_json) {
    session.summary = JSON.parse(row.anonymized_summary_json) as Session['summary'];
  }
  if (row.anonymized_transcript_json) {
    session.transcript = JSON.parse(row.anonymized_transcript_json) as Session['transcript'];
  }

  // 匿名化共有時は meta も匿名化値で上書き（共有ページ・SessionCard 等で
  // meta.clientName / originalFilename / memo がそのまま表示されるのを防ぐ）
  const maskedTerms = row.masked_terms ? (JSON.parse(row.masked_terms) as string[]) : undefined;
  if (row.anonymized_summary_json && session.summary) {
    const masked = (s: string | undefined): string | undefined => {
      if (!s || !maskedTerms || maskedTerms.length === 0) return s;
      const sorted = [...maskedTerms].filter((t) => t.length > 0).sort((a, b) => b.length - a.length);
      return sorted.reduce((text, term) => text.split(term).join('●●'), s);
    };
    session.meta = {
      ...session.meta,
      clientName: session.summary.clientName || masked(session.meta.clientName) || session.meta.clientName,
      originalFilename: masked(session.meta.originalFilename) ?? session.meta.originalFilename,
      memo: masked(session.meta.memo),
    };
  }

  return {
    session,
    isAnonymized: !!row.anonymized_summary_json,
    maskedTerms,
  };
}

export async function getSessionByShareToken(token: string): Promise<Session | null> {
  const data = await getShareData(token);
  return data?.session ?? null;
}

export async function deleteSession(id: string): Promise<void> {
  const p = getPool();
  await p.query('DELETE FROM shares WHERE session_id = $1', [id]);
  await p.query('DELETE FROM sessions WHERE id = $1', [id]);
}

export interface ShareRecord {
  token: string;
  sessionId: string;
  createdAt: string;
  isAnonymized: boolean;
  maskedTerms?: string[];
}

export async function getSharesBySession(sessionId: string): Promise<ShareRecord[]> {
  const p = getPool();
  const res = await p.query(
    'SELECT token, session_id, created_at, masked_terms, anonymized_summary_json FROM shares WHERE session_id = $1 ORDER BY created_at DESC',
    [sessionId]
  );
  return (res.rows as {
    token: string;
    session_id: string;
    created_at: string;
    masked_terms: string | null;
    anonymized_summary_json: string | null;
  }[]).map((row) => ({
    token: row.token,
    sessionId: row.session_id,
    createdAt: row.created_at,
    isAnonymized: !!row.anonymized_summary_json,
    maskedTerms: row.masked_terms ? (JSON.parse(row.masked_terms) as string[]) : undefined,
  }));
}

export async function revokeShare(token: string): Promise<void> {
  const p = getPool();
  await p.query('DELETE FROM shares WHERE token = $1', [token]);
}

export async function getClientSettings(clientName: string): Promise<ClientSettings> {
  const p = getPool();
  const res = await p.query('SELECT * FROM client_settings WHERE client_name = $1', [clientName]);
  if (res.rows.length === 0) {
    return { clientName, notes: '', speakerA: '', speakerB: clientName };
  }
  const row = res.rows[0] as {
    client_name: string;
    notes: string;
    speaker_a_name: string;
    speaker_b_name: string;
    updated_at: string;
  };
  return {
    clientName: row.client_name,
    notes: row.notes,
    speakerA: row.speaker_a_name,
    speakerB: row.speaker_b_name,
    updatedAt: row.updated_at,
  };
}

export async function upsertClientSettings(settings: Omit<ClientSettings, 'updatedAt'>): Promise<void> {
  const p = getPool();
  await p.query(
    `INSERT INTO client_settings (client_name, notes, speaker_a_name, speaker_b_name, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (client_name) DO UPDATE SET
       notes = EXCLUDED.notes,
       speaker_a_name = EXCLUDED.speaker_a_name,
       speaker_b_name = EXCLUDED.speaker_b_name,
       updated_at = NOW()`,
    [settings.clientName, settings.notes, settings.speakerA, settings.speakerB]
  );
}

// ─── ブランド設定 ───────────────────────────────────────────────────────────

export interface BrandSettingsRow {
  enabled: boolean;
  name: string;
  shortName: string;
  hostName: string;
  hostFullName: string;
  hostKeywords: string;  // カンマ区切り
  philosophy: string;
  approach: string;
  hostStrength: string;
  sessionFlow: string;
  modeLabel: string;
  updatedAt?: string;
}

interface BrandSettingsDbRow {
  enabled: boolean;
  name: string;
  short_name: string;
  host_name: string;
  host_full_name: string;
  host_keywords: string;
  philosophy: string;
  approach: string;
  host_strength: string;
  session_flow: string;
  mode_label: string;
  updated_at: string;
}

export async function getBrandSettings(): Promise<BrandSettingsRow | null> {
  try {
    const p = getPool();
    const res = await p.query('SELECT * FROM brand_settings WHERE id = 1');
    if (res.rows.length === 0) return null;
    const row = res.rows[0] as BrandSettingsDbRow;
    return {
      enabled: row.enabled,
      name: row.name,
      shortName: row.short_name,
      hostName: row.host_name,
      hostFullName: row.host_full_name,
      hostKeywords: row.host_keywords,
      philosophy: row.philosophy,
      approach: row.approach,
      hostStrength: row.host_strength,
      sessionFlow: row.session_flow,
      modeLabel: row.mode_label,
      updatedAt: row.updated_at,
    };
  } catch (err) {
    console.error('[EchoNote] getBrandSettings failed:', err);
    return null;
  }
}

export async function upsertBrandSettings(
  settings: Omit<BrandSettingsRow, 'updatedAt'>
): Promise<void> {
  const p = getPool();
  await p.query(
    `INSERT INTO brand_settings (
       id, enabled, name, short_name, host_name, host_full_name, host_keywords,
       philosophy, approach, host_strength, session_flow, mode_label, updated_at
     )
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
     ON CONFLICT (id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       name = EXCLUDED.name,
       short_name = EXCLUDED.short_name,
       host_name = EXCLUDED.host_name,
       host_full_name = EXCLUDED.host_full_name,
       host_keywords = EXCLUDED.host_keywords,
       philosophy = EXCLUDED.philosophy,
       approach = EXCLUDED.approach,
       host_strength = EXCLUDED.host_strength,
       session_flow = EXCLUDED.session_flow,
       mode_label = EXCLUDED.mode_label,
       updated_at = NOW()`,
    [
      settings.enabled,
      settings.name,
      settings.shortName,
      settings.hostName,
      settings.hostFullName,
      settings.hostKeywords,
      settings.philosophy,
      settings.approach,
      settings.hostStrength,
      settings.sessionFlow,
      settings.modeLabel,
    ]
  );
}

// ─── 録音チャンク（分割アップロード） ───────────────────────────────────────

export interface RecordingChunkRow {
  groupId: string;
  chunkIndex: number;
  driveFileId: string;
  filename: string;
  mimeType: string;
  isFinal: boolean;
  clientName: string | null;
  sessionDate: string | null;
  memo: string | null;
  source: string | null;
  createdAt: string;
  mergedAt: string | null;
}

interface RecordingChunkDbRow {
  group_id: string;
  chunk_index: number;
  drive_file_id: string;
  filename: string;
  mime_type: string;
  is_final: boolean;
  client_name: string | null;
  session_date: string | null;
  memo: string | null;
  source: string | null;
  created_at: string;
  merged_at: string | null;
}

function rowToChunk(row: RecordingChunkDbRow): RecordingChunkRow {
  return {
    groupId: row.group_id,
    chunkIndex: row.chunk_index,
    driveFileId: row.drive_file_id,
    filename: row.filename,
    mimeType: row.mime_type,
    isFinal: row.is_final,
    clientName: row.client_name,
    sessionDate: row.session_date,
    memo: row.memo,
    source: row.source,
    createdAt: row.created_at,
    mergedAt: row.merged_at,
  };
}

export async function insertChunk(
  chunk: Omit<RecordingChunkRow, 'createdAt' | 'mergedAt'>
): Promise<void> {
  const p = getPool();
  await p.query(
    `INSERT INTO recording_chunks (
       group_id, chunk_index, drive_file_id, filename, mime_type, is_final,
       client_name, session_date, memo, source
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (group_id, chunk_index) DO UPDATE SET
       drive_file_id = EXCLUDED.drive_file_id,
       filename = EXCLUDED.filename,
       mime_type = EXCLUDED.mime_type,
       is_final = EXCLUDED.is_final,
       client_name = EXCLUDED.client_name,
       session_date = EXCLUDED.session_date,
       memo = EXCLUDED.memo,
       source = EXCLUDED.source`,
    [
      chunk.groupId,
      chunk.chunkIndex,
      chunk.driveFileId,
      chunk.filename,
      chunk.mimeType,
      chunk.isFinal,
      chunk.clientName,
      chunk.sessionDate,
      chunk.memo,
      chunk.source,
    ]
  );
}

/** 指定 groupId の全チャンクを chunkIndex 昇順で返す（未マージのみ） */
export async function getChunksByGroup(groupId: string): Promise<RecordingChunkRow[]> {
  const p = getPool();
  const res = await p.query(
    `SELECT * FROM recording_chunks
     WHERE group_id = $1 AND merged_at IS NULL
     ORDER BY chunk_index ASC`,
    [groupId]
  );
  return (res.rows as RecordingChunkDbRow[]).map(rowToChunk);
}

/** 指定 groupId の全チャンクをマージ済みとしてマーク */
export async function markChunksMerged(groupId: string): Promise<void> {
  const p = getPool();
  await p.query(
    `UPDATE recording_chunks SET merged_at = NOW() WHERE group_id = $1 AND merged_at IS NULL`,
    [groupId]
  );
}

/**
 * 古い未マージのチャンクグループを取得（タイムアウト過ぎてもマージされていない孤児）。
 * 例: createdAt が thresholdSec 秒以上前のチャンクのみを含むグループを返す。
 */
export async function getStaleChunkGroups(thresholdSec: number): Promise<string[]> {
  const p = getPool();
  const res = await p.query(
    `SELECT DISTINCT group_id FROM recording_chunks
     WHERE merged_at IS NULL
       AND created_at < NOW() - ($1 || ' seconds')::interval`,
    [String(thresholdSec)]
  );
  return (res.rows as { group_id: string }[]).map((r) => r.group_id);
}

/** S2S用: セッションのクライアント名を付け替える（伴走ボットの「直近の録音を〇〇さんに紐づけて」） */
export async function updateSessionClientName(id: string, clientName: string): Promise<boolean> {
  const p = getPool();
  const res = await p.query(`UPDATE sessions SET client_name = $2 WHERE id = $1`, [id, clientName]);
  return (res.rowCount ?? 0) > 0;
}
