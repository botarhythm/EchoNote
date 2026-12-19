import { NextRequest, NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { claimNextPendingSession } from '@/lib/db';
import { jstDateOf } from '@/lib/claude';
import { getBrandConfig } from '@/lib/branding';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 外部の係（Pi）が、処理待ちの録音を 1 件引き受ける。無ければ 204。
 * 係は短い間隔でここだけを叩き、仕事があるときだけ文字起こしと claude -p を起動する。
 */
export async function POST(request: NextRequest) {
  const denied = checkWorkerAuth(request);
  if (denied) return denied;
  const claimed = await claimNextPendingSession();
  if (!claimed) return new NextResponse(null, { status: 204 });
  const s = claimed.session;
  // 話者の割り振りに使う（話者A＝ホスト）
  const brand = await getBrandConfig().catch(() => null);
  return NextResponse.json({
    host: brand ? `${brand.hostFullName}（${brand.hostName}）` : null,
    id: s.id,
    claimId: claimed.claimId,
    filename: s.meta.originalFilename,
    mimeType: s.meta.mimeType,
    uploadDate: jstDateOf(s.createdAt),
  });
}
