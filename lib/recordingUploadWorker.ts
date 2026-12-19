
import 'server-only';
import { randomUUID } from 'node:crypto';
import { uploadStagedRecording } from './recordingStorage';
import { supabaseAdmin } from './supabaseAdmin';

type UploadJob = {
  id: string;
  s3_key: string;
  name: string;
  mime_type: string;
  attempt_count: number;
  upload_lease_owner: string | null;
  resumable_upload_url?: string | null;
  resumable_upload_offset?: number | null;
};

const RETRY_DELAYS_MS = [
  5_000,
  15_000,
  30_000,
  60_000,
  120_000,
  300_000,
  600_000,
];

function jitter(delayMs: number) {
  const jitterRatio = 0.8 + Math.random() * 0.4;
  return Math.round(delayMs * jitterRatio);
}

function httpStatus(error: unknown) {
  if (!error || typeof error !== 'object') return null;

  const candidate = error as {
    status?: unknown;
    response?: { status?: unknown };
  };

  const status = candidate.status ?? candidate.response?.status;

  return typeof status === 'number' ? status : null;
}

async function failOrRetry(job: UploadJob, error: unknown) {
  const attempt = job.attempt_count;
  const status = httpStatus(error);

  const permanent =
    status !== null &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429;

  const exhausted = attempt >= 8 || permanent;

  if (exhausted) {
    const { data: updated, error: updateError } = await supabaseAdmin
      .from('lecture_recordings')
      .update({
        status: 'failed',
        last_error: `Recording upload to Google Drive failed${
          status ? ` (HTTP ${status})` : ''
        }.`,
        next_attempt_at: null,
        upload_started_at: null,
        upload_lease_owner: null,
        upload_lease_expires_at: null,
        resumable_upload_url: null,
        resumable_upload_offset: null,
      })
      .eq('id', job.id)
      .eq('status', 'uploading')
      .eq('upload_lease_owner', job.upload_lease_owner)
      .select('id')
      .maybeSingle();

    if (updateError) throw updateError;
    if (!updated) {
      throw new Error(
        'Recording upload lease changed before failure finalization.'
      );
    }

    return;
  }

  const delay = jitter(
    RETRY_DELAYS_MS[
      Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)
    ]
  );

  const { data: updated, error: updateError } = await supabaseAdmin
    .from('lecture_recordings')
    .update({
      status: 'upload_pending',
      next_attempt_at: new Date(Date.now() + delay).toISOString(),
      last_error: `Recording upload to Google Drive failed${
        status ? ` (HTTP ${status})` : ''
      }.`,
      upload_started_at: null,
      upload_lease_owner: null,
      upload_lease_expires_at: null,
    })
    .eq('id', job.id)
    .eq('status', 'uploading')
    .eq('upload_lease_owner', job.upload_lease_owner)
    .select('id')
    .maybeSingle();

  if (updateError) throw updateError;
  if (!updated) {
    throw new Error(
      'Recording upload lease changed before retry scheduling.'
    );
  }
}

export async function processRecordingUploadJobs(limit = 3) {
  const owner = randomUUID();

  const { data, error } = await supabaseAdmin.rpc(
    'claim_recording_upload_jobs',
    {
      p_owner: owner,
      p_limit: Math.max(1, Math.min(limit, 10)),
      p_lease_seconds: 900,
    }
  );

  if (error) throw error;

  const jobs = (data || []) as UploadJob[];

  let processed = 0;
  let failures = 0;

  for (let index = 0; index < jobs.length; index += 3) {
    const batch = jobs.slice(index, index + 3);

    await Promise.all(
      batch.map(async (job) => {
        if (!job.upload_lease_owner) {
          failures += 1;
          return;
        }

        const leasedJob = {
          ...job,
          upload_lease_owner: job.upload_lease_owner,
        };

        let leaseActive = true;

        const heartbeat = setInterval(() => {
          void supabaseAdmin
            .rpc('renew_recording_upload_lease', {
              p_recording_id: job.id,
              p_owner: job.upload_lease_owner,
              p_lease_seconds: 900,
            })
            .then(({ data: renewed, error }) => {
              if (error || renewed !== true) {
                leaseActive = false;

                console.error(
                  'Recording upload lease renewal failed.',
                  {
                    recordingId: job.id,
                    code: (error as { code?: unknown }).code,
                  }
                );
              }
            });
        }, 5 * 60_000);

        try {
          if (!leaseActive) {
            throw new Error('Recording upload lease is inactive.');
          }

          await uploadStagedRecording({
            ...leasedJob,
            isLeaseActive: () => leaseActive,
          });

          processed += 1;
        } catch (error) {
          failures += 1;
          await failOrRetry(leasedJob, error);
        } finally {
          clearInterval(heartbeat);
        }
      })
    );
  }

  return {
    claimed: jobs.length,
    processed,
    failures,
  };
}
