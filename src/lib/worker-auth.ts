import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { isCurrentClaim } from './db';

/**
 * 外部の係（Pi）用の認証。Authorization: Bearer <ECHONOTE_WORKER_TOKEN>。
 * 読取（ECHONOTE_READ_TOKEN）・受け口（ECHONOTE_INGEST_TOKEN）とは別の鍵にする。
 * @returns 通さないときの応答。通すときは null。
 */
export function checkWorkerAuth(request: NextRequest): NextResponse | null {
  const expected = process.env.ECHONOTE_WORKER_TOKEN;
  if (!expected) {
    return NextResponse.json({ error: 'worker API 無効（ECHONOTE_WORKER_TOKEN 未設定）' }, { status: 503 });
  }
  const h = request.headers.get('authorization') || '';
  const presented = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(expected);
  if (presented.length !== want.length || !timingSafeEqual(presented, want)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}

/**
 * 係の書き込み（prompt・result・error など）が、いまの引き受けのものかを確かめる。
 * 係は claim で受け取った claimId を X-Claim-Id ヘッダーで送る。
 * @returns 通さないときの応答（409）。通すときは null。
 */
export async function checkClaim(request: NextRequest, id: string): Promise<NextResponse | null> {
  const claimId = request.headers.get('x-claim-id');
  if (!(await isCurrentClaim(id, claimId))) {
    return NextResponse.json({ error: 'この録音の引き受けは無効です（渡し直されたか、処理中ではない）' }, { status: 409 });
  }
  return null;
}
