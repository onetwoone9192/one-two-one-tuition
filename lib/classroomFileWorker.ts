import 'server-only';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  assertDriveConfigured,
  findDriveFileByAppProperty,
  setDriveFileAppProperties,
  uploadDriveFile,
  verifyDriveFile,
} from './googleDrive';
import { supabaseAdmin } from './supabaseAdmin';

type PendingFile = {
  id: string;
  meeting_id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  expires_at: string;
  pending_storage_path: string;
  upload_attempt_count: number;
  upload_lease_owner: string | null;
};

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

export async function processPendingClassroomFiles(limit = 3) {
  const owner = randomUUID();
  const { data, error } = await supabaseAdmin.rpc(
    'claim_classroom_file_upload_jobs',
    {
      p_owner: owner,
      p_limit: Math.max(1, Math.min(limit, 10)),
      p_lease_seconds: 900,
    }
  );
  if (error) throw error;

  let processed = 0;
  let failures = 0;
  for (const file of (data || []) as PendingFile[]) {
    if (!file.upload_lease_owner) {
      failures += 1;
      continue;
    }
    let leaseActive = true;
    const heartbeat = setInterval(() => {
      void supabaseAdmin.rpc('renew_classroom_file_upload_lease', {
        p_file_id: file.id,
        p_owner: file.upload_lease_owner,
        p_lease_seconds: 900,
      }).then(({ data: renewed, error: renewalError }) => {
        if (renewalError || renewed !== true) {
          leaseActive = false;
          console.error('Classroom file lease renewal failed.', {
            fileId: file.id,
          });
        }
      });
    }, 5 * 60_000);

    try {
      if (!leaseActive) throw new Error('Classroom file upload lease is inactive.');
      assertDriveConfigured();
      const downloaded = await supabaseAdmin.storage
        .from('classroom-file-staging')
        .download(file.pending_storage_path);
      if (downloaded.error) throw downloaded.error;
      const bytes = Buffer.from(await downloaded.data.arrayBuffer());
      if (bytes.length < 1) throw new Error('Pending classroom file is empty.');

      const existing = await supabaseAdmin
        .from('classroom_files')
        .select('id')
        .eq('id', file.id)
        .eq('drive_upload_status', 'uploading')
        .eq('upload_lease_owner', file.upload_lease_owner)
        .maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) {
        throw new Error('Classroom file lease changed before upload.');
      }
      if (!leaseActive) throw new Error('Classroom file upload lease expired.');

      const existingDriveFile = await findDriveFileByAppProperty(
        'ott_file_id',
        file.id
      );
      const driveFileId =
        existingDriveFile ||
        (await uploadDriveFile({
          name: file.name,
          mimeType: file.mime_type,
          body: Readable.from(bytes),
          size: bytes.length,
          shouldContinue: () => leaseActive,
          appProperties: {
            ott_kind: 'classroom_file',
            ott_file_id: file.id,
            ott_meeting_id: file.meeting_id,
            ott_expires_at: file.expires_at,
          },
        }));
      await setDriveFileAppProperties(driveFileId, {
        ott_kind: 'classroom_file',
        ott_file_id: file.id,
        ott_meeting_id: file.meeting_id,
        ott_expires_at: file.expires_at,
      });
      await verifyDriveFile(driveFileId);
      if (!leaseActive) throw new Error('Classroom file upload lease expired.');

      const { data: finalized, error: finalizeError } = await supabaseAdmin
        .from('classroom_files')
        .update({
          drive_file_id: driveFileId,
          drive_upload_status: 'available',
          upload_started_at: null,
          upload_lease_owner: null,
          upload_lease_expires_at: null,
          pending_storage_path: null,
        })
        .eq('id', file.id)
        .eq('drive_upload_status', 'uploading')
        .eq('upload_lease_owner', file.upload_lease_owner)
        .select('id')
        .maybeSingle();
      if (finalizeError) throw finalizeError;
      if (!finalized) {
        throw new Error('Classroom file lease changed before finalization.');
      }

      await supabaseAdmin.storage
        .from('classroom-file-staging')
        .remove([file.pending_storage_path]);
      processed += 1;
    } catch (error) {
      failures += 1;
      const attempt = file.upload_attempt_count;
      const exhausted = attempt >= 8;
      const delay =
        RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
      const { data: retried, error: retryError } = await supabaseAdmin
        .from('classroom_files')
        .update(
          exhausted
            ? {
                drive_upload_status: 'failed',
                upload_started_at: null,
                upload_lease_owner: null,
                upload_lease_expires_at: null,
              }
            : {
                drive_upload_status: 'pending',
                upload_next_attempt_at: new Date(
                  Date.now() + delay
                ).toISOString(),
                upload_started_at: null,
                upload_lease_owner: null,
                upload_lease_expires_at: null,
              }
        )
        .eq('id', file.id)
        .eq('drive_upload_status', 'uploading')
        .eq('upload_lease_owner', file.upload_lease_owner)
        .select('id')
        .maybeSingle();
      if (retryError) {
        console.error('Classroom file retry state update failed.', {
          fileId: file.id,
        });
      } else if (!retried) {
        console.error('Classroom file retry update matched no owned lease.', {
          fileId: file.id,
        });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  return { claimed: (data || []).length, processed, failures };
}
