import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  deleteDriveFile,
  listExpiredTaggedDriveFiles,
} from '../../../../lib/googleDrive';
import { uploadStagedRecording } from '../../../../lib/recordingStorage';
import { supabaseAdmin } from '../../../../lib/supabaseAdmin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function isAuthorized(request: NextRequest) {
  const expected = process.env.CRON_SECRET;
  const supplied = (request.headers.get('authorization') || '').replace(
    /^Bearer\s+/i,
    ''
  );
  if (!expected || !supplied) return false;
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  return (
    expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer)
  );
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  }

  const now = new Date().toISOString();
  let deletedFiles = 0;
  let deletedRecordings = 0;
  let retriedRecordings = 0;
  let failures = 0;

  const { data: expiredFiles, error: filesError } = await supabaseAdmin
    .from('classroom_files')
    .select('id, drive_file_id')
    .lte('expires_at', now)
    .limit(100);
  if (filesError) {
    console.error('Scheduled file metadata lookup failed.');
    return NextResponse.json({ error: 'Cleanup lookup failed.' }, { status: 500 });
  }

  for (const file of expiredFiles || []) {
    try {
      await deleteDriveFile(file.drive_file_id);
      const { error } = await supabaseAdmin
        .from('classroom_files')
        .delete()
        .eq('id', file.id);
      if (error) throw error;
      deletedFiles += 1;
    } catch {
      failures += 1;
    }
  }

  try {
    const taggedFiles = await listExpiredTaggedDriveFiles(new Date(now));
    for (const fileId of taggedFiles) {
      try {
        await deleteDriveFile(fileId);
        deletedFiles += 1;
      } catch {
        failures += 1;
      }
    }
  } catch {
    console.error('Scheduled Drive orphan cleanup failed.');
    failures += 1;
  }

  const { data: expiredRecordings, error: recordingsError } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, drive_file_id')
    .eq('status', 'available')
    .lte('expires_at', now)
    .limit(100);
  if (recordingsError) {
    console.error('Scheduled recording metadata lookup failed.');
    return NextResponse.json({ error: 'Cleanup lookup failed.' }, { status: 500 });
  }

  for (const recording of expiredRecordings || []) {
    try {
      if (recording.drive_file_id) {
        await deleteDriveFile(recording.drive_file_id);
      }
      const { error } = await supabaseAdmin
        .from('lecture_recordings')
        .delete()
        .eq('id', recording.id);
      if (error) throw error;
      deletedRecordings += 1;
    } catch {
      failures += 1;
    }
  }

  const failedCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { error: failedCleanupError } = await supabaseAdmin
    .from('lecture_recordings')
    .delete()
    .eq('status', 'failed')
    .lte('created_at', failedCutoff);
  if (failedCleanupError) {
    console.error('Scheduled failed recording metadata cleanup failed.');
    failures += 1;
  }

  const { data: pending, error: pendingError } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, s3_key, name, mime_type, attempt_count')
    .eq('status', 'upload_pending')
    .lte('next_attempt_at', now)
    .lt('attempt_count', 8)
    .limit(1);
  if (pendingError) {
    console.error('Scheduled recording retry lookup failed.');
    return NextResponse.json({ error: 'Cleanup lookup failed.' }, { status: 500 });
  }

  const staleUploadCutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { error: staleError } = await supabaseAdmin
    .from('lecture_recordings')
    .update({
      status: 'upload_pending',
      next_attempt_at: now,
      upload_started_at: null,
    })
    .eq('status', 'uploading')
    .lte('upload_started_at', staleUploadCutoff);
  if (staleError) {
    console.error('Could not recover stale recording uploads.');
    failures += 1;
  }

  for (const recording of pending || []) {
    retriedRecordings += 1;
    const { data: claimed, error: claimError } = await supabaseAdmin
      .from('lecture_recordings')
      .update({
        status: 'uploading',
        upload_started_at: new Date().toISOString(),
      })
      .eq('id', recording.id)
      .eq('status', 'upload_pending')
      .select('id')
      .maybeSingle();
    if (claimError) {
      failures += 1;
      continue;
    }
    if (!claimed) continue;

    try {
      await uploadStagedRecording(recording);
    } catch {
      const attempt = recording.attempt_count + 1;
      const { error } = await supabaseAdmin
        .from('lecture_recordings')
        .update({
          status: attempt >= 8 ? 'failed' : 'upload_pending',
          attempt_count: attempt,
          last_error: 'Recording upload to Google Drive failed.',
          next_attempt_at:
            attempt >= 8
              ? null
              : new Date(
                  Date.now() + Math.min(6 * 60, 2 ** Math.min(attempt, 8)) * 60_000
                ).toISOString(),
          upload_started_at: null,
        })
        .eq('id', recording.id);
      if (error) failures += 1;
      failures += 1;
    }
  }

  return NextResponse.json({
    deletedFiles,
    deletedRecordings,
    retriedRecordings,
    failures,
  });
}
