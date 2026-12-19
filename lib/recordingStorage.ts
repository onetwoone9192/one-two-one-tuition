import 'server-only';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import {
  findDriveFileByAppProperty,
  setDriveFileAppProperties,
  uploadDriveFile,
  verifyDriveFile,
} from './googleDrive';
import { supabaseAdmin } from './supabaseAdmin';

export class RecordingStorageConfigurationError extends Error {
  readonly missingVariables: string[];

  constructor(missingVariables: string[] = []) {
    super('Recording staging storage is not configured.');
    this.name = 'RecordingStorageConfigurationError';
    this.missingVariables = missingVariables;
  }
}

export function getRecordingS3Config() {
  const { RECORDING_S3_BUCKET, RECORDING_S3_REGION, RECORDING_S3_ACCESS_KEY_ID, RECORDING_S3_SECRET_ACCESS_KEY } =
    process.env;
  const missing = [
    !RECORDING_S3_BUCKET && 'RECORDING_S3_BUCKET',
    !RECORDING_S3_REGION && 'RECORDING_S3_REGION',
    !RECORDING_S3_ACCESS_KEY_ID && 'RECORDING_S3_ACCESS_KEY_ID',
    !RECORDING_S3_SECRET_ACCESS_KEY && 'RECORDING_S3_SECRET_ACCESS_KEY',
  ].filter(Boolean) as string[];
  if (missing.length) {
    throw new RecordingStorageConfigurationError(missing);
  }

  return {
    bucket: RECORDING_S3_BUCKET!,
    region: RECORDING_S3_REGION!,
    accessKeyId: RECORDING_S3_ACCESS_KEY_ID!,
    secretAccessKey: RECORDING_S3_SECRET_ACCESS_KEY!,
    endpoint: process.env.RECORDING_S3_ENDPOINT || undefined,
  };
}

export function createRecordingS3Client() {
  const config = getRecordingS3Config();
  return new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: Boolean(config.endpoint),
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

export async function deleteStagedRecording(s3Key: string) {
  const s3Config = getRecordingS3Config();
  const s3 = createRecordingS3Client();
  await s3.send(
    new DeleteObjectCommand({
      Bucket: s3Config.bucket,
      Key: s3Key,
    })
  );
}

export async function uploadStagedRecording(recording: {
  id: string;
  s3_key: string;
  name: string;
  mime_type: string;
  upload_lease_owner: string;
  resumable_upload_url?: string | null;
  resumable_upload_offset?: number | null;
  isLeaseActive?: () => boolean;
}) {
  if (recording.isLeaseActive && !recording.isLeaseActive()) {
    throw new Error('Recording upload lease is inactive.');
  }
  const s3Config = getRecordingS3Config();
  const s3 = createRecordingS3Client();
  const staged = await s3.send(
    new GetObjectCommand({
      Bucket: s3Config.bucket,
      Key: recording.s3_key,
    })
  );
  if (!staged.Body) {
    throw new Error('Staged recording has no content.');
  }
  if (!staged.ContentLength || staged.ContentLength < 1) {
    throw new Error('Staged recording has an invalid size.');
  }

  const existingDriveFile = await findDriveFileByAppProperty(
    'recording_id',
    recording.id
  );
  const fallbackExpiry = new Date(
    Date.now() + 3 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000
  ).toISOString();
  const driveFileId =
    existingDriveFile ||
    (await uploadDriveFile({
      name: recording.name,
      mimeType: recording.mime_type,
      body: Readable.from(staged.Body as AsyncIterable<Uint8Array>),
      appProperties: {
        recording_id: recording.id,
        ott_kind: 'lecture_recording',
        ott_expires_at: fallbackExpiry,
      },
      size: staged.ContentLength,
      resumableUploadUrl: recording.resumable_upload_url,
      resumableUploadOffset: recording.resumable_upload_offset || 0,
      shouldContinue: recording.isLeaseActive,
      onSession: async (sessionUrl, offset) => {
        if (recording.isLeaseActive && !recording.isLeaseActive()) {
          throw new Error('Recording upload lease is inactive.');
        }
        const { data: sessionUpdated, error: sessionError } = await supabaseAdmin
          .from('lecture_recordings')
          .update({
            resumable_upload_url: sessionUrl,
            resumable_upload_offset: offset,
          })
          .eq('id', recording.id)
          .eq('status', 'uploading')
          .eq('upload_lease_owner', recording.upload_lease_owner)
          .select('id')
          .maybeSingle();
        if (sessionError) throw sessionError;
        if (!sessionUpdated) {
          throw new Error('Recording upload lease changed while persisting resumable session.');
        }
      },
    }));

  const uploadedAt = new Date();
  const expiresAt = new Date(
    uploadedAt.getTime() + 3 * 24 * 60 * 60 * 1000
  ).toISOString();
  await setDriveFileAppProperties(driveFileId, {
    recording_id: recording.id,
    ott_kind: 'lecture_recording',
    ott_expires_at: expiresAt,
  });
  await verifyDriveFile(driveFileId);
  if (recording.isLeaseActive && !recording.isLeaseActive()) {
    throw new Error('Recording upload lease expired before finalization.');
  }
  const { data: finalized, error } = await supabaseAdmin
    .from('lecture_recordings')
    .update({
      drive_file_id: driveFileId,
      size_bytes: staged.ContentLength,
      status: 'available',
      attempt_count: 0,
      uploaded_at: uploadedAt.toISOString(),
      expires_at: expiresAt,
      last_error: null,
      next_attempt_at: null,
      upload_started_at: null,
      upload_lease_owner: null,
      upload_lease_expires_at: null,
      resumable_upload_url: null,
      resumable_upload_offset: null,
    })
    .eq('id', recording.id)
    .eq('status', 'uploading')
    .eq('upload_lease_owner', recording.upload_lease_owner)
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!finalized) {
    throw new Error('Recording upload lease changed before database finalization.');
  }

  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: s3Config.bucket,
        Key: recording.s3_key,
      })
    );
  } catch {
    console.error('Temporary recording could not be removed from staging storage.');
  }
}
