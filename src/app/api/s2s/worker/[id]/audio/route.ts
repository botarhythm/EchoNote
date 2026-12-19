import { NextRequest, NextResponse } from 'next/server';
import { checkWorkerAuth, checkClaim } from '@/lib/worker-auth';
import { getSessionLite } from '@/lib/db';
import { downloadFile } from '@/lib/drive';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 引き受けた録音の音声そのもの（Drive から）。 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = checkWorkerAuth(request);
  if (denied) return denied;
  const { id } = await params;
  const stale = await checkClaim(request, id);
  if (stale) return stale;
  const s = await getSessionLite(id);
  if (!s) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const buf = await downloadFile(id);
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      'content-type': s.meta.mimeType || 'application/octet-stream',
      'content-length': String(buf.length),
    },
  });
}
