import { NextRequest, NextResponse } from 'next/server';
import { Readable } from 'node:stream';
import {
  assertDriveConfigured,
  deleteDriveFile,
  GoogleDriveConfigurationError,
  setDriveFileAppProperties,
  uploadDriveFile,
} from '../../../lib/googleDrive';
import {
  authErrorResponse,
  verifyParticipant,
} from '../../../lib/livekitParticipant';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

export const runtime = 'nodejs';

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const allowedTypes = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

function matchesFileSignature(mimeType: string, bytes: Buffer) {
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (mimeType === 'image/webp') {
    return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  }
  if (mimeType === 'application/pdf') {
    return bytes.toString('ascii', 0, 5) === '%PDF-';
  }
  if (mimeType === 'application/msword') {
    return bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  }
  if (mimeType.startsWith('application/vnd.openxmlformats-officedocument.')) {
    return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  }
  if (mimeType === 'application/vnd.ms-excel' || mimeType === 'application/vnd.ms-powerpoint') {
    return bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  }
  return false;
}

export async function POST(request: NextRequest) {
  try {
    const authorization = request.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';
    if (!token) {
      return NextResponse.json({ error: 'Classroom authentication required.' }, { status: 401 });
    }

    const participant = await verifyParticipant(request);
    if (participant.role === 'admin') {
      return NextResponse.json({ error: 'Admins cannot upload class files.' }, { status: 403 });
    }

    const formData = await request.formData();
    const meetingId = formData.get('room');
    const file = formData.get('file');
    if (typeof meetingId !== 'string' || !meetingId.trim() || meetingId.length > 200) {
      return NextResponse.json({ error: 'Valid Meeting ID is required.' }, { status: 400 });
    }
    if (participant.meetingId !== meetingId.trim()) {
      return NextResponse.json({ error: 'Meeting ID does not match classroom access.' }, { status: 403 });
    }
    assertDriveConfigured();

    if (!(file instanceof File) || !allowedTypes.has(file.type)) {
      return NextResponse.json({ error: 'This file type is not allowed.' }, { status: 400 });
    }
    if (file.size < 1 || file.size > MAX_FILE_SIZE) {
      return NextResponse.json({ error: 'File must be smaller than 10 MB.' }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (!matchesFileSignature(file.type, buffer)) {
      return NextResponse.json({ error: 'File content does not match its type.' }, { status: 400 });
    }

    const name = file.name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200);
    if (!name.trim()) {
      return NextResponse.json({ error: 'A valid file name is required.' }, { status: 400 });
    }
    const cleanupExpiry = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000).toISOString();
    const driveFileId = await uploadDriveFile({
      name,
      mimeType: file.type,
      body: Readable.from(buffer),
      appProperties: {
        ott_kind: 'classroom_file',
        ott_expires_at: cleanupExpiry,
      },
    });

    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString();
    await setDriveFileAppProperties(driveFileId, {
      ott_kind: 'classroom_file',
      ott_expires_at: expiresAt,
    });
    const { data, error } = await supabaseAdmin
      .from('classroom_files')
      .insert({
        meeting_id: meetingId,
        drive_file_id: driveFileId,
        name,
        mime_type: file.type,
        size_bytes: file.size,
        uploader_identity: participant.identity,
        created_at: createdAt.toISOString(),
        expires_at: expiresAt,
      })
      .select('id, name, mime_type, size_bytes, expires_at')
      .single();

    if (error) {
      await deleteDriveFile(driveFileId);
      throw error;
    }

    return NextResponse.json({
      success: true,
      file: {
        fileId: data.id,
        name: data.name,
        size: data.size_bytes,
        type: data.mime_type,
        expiresAt: data.expires_at,
      },
    });
  } catch (error) {
    if (error instanceof GoogleDriveConfigurationError) {
      return NextResponse.json(
        { error: 'Google Drive storage is not configured.' },
        { status: 503 }
      );
    }
    const failure = authErrorResponse(error);
    if (failure.status !== 500) {
      return NextResponse.json(
        { error: failure.error },
        { status: failure.status }
      );
    }
    console.error('Classroom file upload failed.');
    return NextResponse.json({ error: 'File upload failed.' }, { status: 500 });
  }
}
