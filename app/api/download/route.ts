import { NextRequest, NextResponse } from 'next/server';
import { Readable } from 'node:stream';
import { downloadDriveFile } from '../../../lib/googleDrive';
import {
  authErrorResponse,
  verifyParticipant,
} from '../../../lib/livekitParticipant';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const fileId = typeof body.fileId === 'string' ? body.fileId : '';
    if (body.kind !== undefined && !['file', 'recording'].includes(body.kind)) {
      return NextResponse.json({ error: 'Invalid file type.' }, { status: 400 });
    }
    const kind = body.kind === 'recording' ? 'recording' : 'file';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(fileId)) {
      return NextResponse.json({ error: 'Invalid file identifier.' }, { status: 400 });
    }

    const authorization = request.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';
    if (!token) {
      return NextResponse.json({ error: 'Classroom authentication required.' }, { status: 401 });
    }
    const participant = await verifyParticipant(request, undefined, { allowAdmin: true });

    const table = kind === 'recording' ? 'lecture_recordings' : 'classroom_files';
    let query = supabaseAdmin
      .from(table)
      .select('drive_file_id, name, mime_type, size_bytes')
      .eq('id', fileId)
      .eq('meeting_id', participant.meetingId)
      .gt('expires_at', new Date().toISOString());
    if (kind === 'recording') query = query.eq('status', 'available');
    const { data: file, error } = await query.maybeSingle();
    if (error) throw error;
    if (!file) {
      return NextResponse.json({ error: 'File not found for this meeting.' }, { status: 404 });
    }

    const driveResponse = await downloadDriveFile(file.drive_file_id);
    const stream = Readable.toWeb(driveResponse.data) as ReadableStream<Uint8Array>;
    const safeName = encodeURIComponent(file.name).replace(
      /['()]/g,
      (character) =>
        `%${character.charCodeAt(0).toString(16).toUpperCase()}`
    );
    return new Response(stream, {
      headers: {
        'Content-Type': file.mime_type,
        'Content-Length': String(file.size_bytes),
        'Content-Disposition': `inline; filename*=UTF-8''${safeName}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    const failure = authErrorResponse(error);
    if (failure.status !== 500) {
      return NextResponse.json(
        { error: failure.error },
        { status: failure.status }
      );
    }
    console.error('Classroom file download failed.');
    return NextResponse.json({ error: 'File download failed.' }, { status: 500 });
  }
}
