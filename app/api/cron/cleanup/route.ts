import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  deleteDriveFile,
  listExpiredTaggedDriveFiles,
} from '../../../../lib/googleDrive';
import { processRecordingUploadJobs } from '../../../../lib/recordingUploadWorker';
import { deleteStagedRecording } from '../../../../lib/recordingStorage';
import { processPendingClassroomFiles } from '../../../../lib/classroomFileWorker';
import { syncChatHistoryArchives } from '../../../../lib/chatHistoryArchive';
import { supabaseAdmin } from '../../../../lib/supabaseAdmin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function safeErrorDetails(error: unknown) {
  if (!error || typeof error !== 'object') {
    return { name: 'UnknownError' };
  }

  const value = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    status?: unknown;
  };
  return {
    name: typeof value.name === 'string' ? value.name : 'Error',
    ...(typeof value.code === 'string' ? { code: value.code } : {}),
    ...(typeof value.status === 'number' ? { status: value.status } : {}),
    ...(typeof value.message === 'string'
      ? {
          message: value.message
            .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
            .replace(/(password|secret|token|key)=\S+/gi, '$1=[REDACTED]')
            .slice(0, 300),
        }
      : {}),
  };
}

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

  let retriedRecordings = 0;
  let retriedClassroomFiles = 0;
  let failures = 0;
  try {
    await syncChatHistoryArchives();
  } catch (error) {
    console.error('Cleanup operation failed: chat archive synchronization.', safeErrorDetails(error));
    failures += 1;
  }
  try {
    const fileResult = await processPendingClassroomFiles(3);
    retriedClassroomFiles = fileResult.claimed;
  } catch (error) {
    console.error('Cleanup operation failed: classroom file retry worker.', safeErrorDetails(error));
    failures += 1;
  }
  try {
    const uploadResult = await processRecordingUploadJobs(3);
    retriedRecordings = uploadResult.claimed;
  } catch (error) {
    console.error('Cleanup operation failed: recording upload retry worker.', safeErrorDetails(error));
    failures += 1;
  }

  const now = new Date().toISOString();
  let deletedFiles = 0;
  let deletedRecordings = 0;

  const { data: expiredFiles, error: filesError } = await supabaseAdmin
    .from('classroom_files')
    .select('id, drive_file_id, pending_storage_path')
    .lte('expires_at', now)
    .limit(100);
  if (filesError) {
    console.error('Cleanup operation failed: expired classroom file lookup.', safeErrorDetails(filesError));
    return NextResponse.json(
      {
        error: 'Cleanup lookup failed.',
        operation: 'expired_classroom_files',
        ...safeErrorDetails(filesError),
        message: undefined,
      },
      { status: 500 }
    );
  }

  for (const file of expiredFiles || []) {
    try {
      if (file.drive_file_id) {
        await deleteDriveFile(file.drive_file_id);
      }
      if (file.pending_storage_path) {
        const { error: stagingError } = await supabaseAdmin.storage
          .from('classroom-file-staging')
          .remove([file.pending_storage_path]);
        if (stagingError) throw stagingError;
      }
      const { error } = await supabaseAdmin
        .from('classroom_files')
        .delete()
        .eq('id', file.id);
      if (error) throw error;
      deletedFiles += 1;
    } catch (error) {
      console.error('Cleanup operation failed: expired classroom file deletion.', safeErrorDetails(error));
      failures += 1;
    }
  }

  try {
    const taggedFiles = await listExpiredTaggedDriveFiles(new Date(now));
    for (const fileId of taggedFiles) {
      try {
        await deleteDriveFile(fileId);
        deletedFiles += 1;
      } catch (error) {
        console.error('Cleanup operation failed: expired Drive orphan deletion.', safeErrorDetails(error));
        failures += 1;
      }
    }
  } catch (error) {
    console.error('Cleanup operation failed: expired Drive orphan lookup.', safeErrorDetails(error));
    failures += 1;
  }

  const { data: expiredRecordings, error: recordingsError } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, drive_file_id, s3_key')
    .eq('status', 'available')
    .lte('expires_at', now)
    .limit(100);
  if (recordingsError) {
    console.error('Cleanup operation failed: expired recording lookup.', safeErrorDetails(recordingsError));
    return NextResponse.json(
      {
        error: 'Cleanup lookup failed.',
        operation: 'expired_recordings',
        ...safeErrorDetails(recordingsError),
        message: undefined,
      },
      { status: 500 }
    );
  }

  for (const recording of expiredRecordings || []) {
    try {
      if (recording.drive_file_id) {
        await deleteDriveFile(recording.drive_file_id);
      }
      if (recording.s3_key) {
        await deleteStagedRecording(recording.s3_key);
      }
      const { error } = await supabaseAdmin
        .from('lecture_recordings')
        .delete()
        .eq('id', recording.id);
      if (error) throw error;
      deletedRecordings += 1;
    } catch (error) {
      console.error('Cleanup operation failed: expired recording deletion.', safeErrorDetails(error));
      failures += 1;
    }
  }

  const failedCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: failedRecordings, error: failedLookupError } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, s3_key')
    .eq('status', 'failed')
    .lte('created_at', failedCutoff)
    .limit(100);
  if (failedLookupError) {
    console.error('Cleanup operation failed: failed recording staging lookup.', safeErrorDetails(failedLookupError));
    failures += 1;
  } else {
    for (const recording of failedRecordings || []) {
      try {
        await deleteStagedRecording(recording.s3_key);
        const { error } = await supabaseAdmin
          .from('lecture_recordings')
          .delete()
          .eq('id', recording.id);
        if (error) throw error;
      } catch (error) {
        console.error('Cleanup operation failed: failed recording staging deletion.', safeErrorDetails(error));
        failures += 1;
      }
    }
  }

  return NextResponse.json({
    deletedFiles,
    deletedRecordings,
    retriedRecordings,
    retriedClassroomFiles,
    failures,
  });
}
