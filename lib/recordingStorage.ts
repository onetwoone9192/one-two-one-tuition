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
} from './googleDrive';
import { supabaseAdmin } from './supabaseAdmin';

export class RecordingStorageConfigurationError extends Error {
  constructor() {
    super('Recording staging storage is not configured.');
    this.name = 'RecordingStorageConfigurationError';
  }
}

export function getRecordingS3Config() {
  const { RECORDING_S3_BUCKET, RECORDING_S3_REGION, RECORDING_S3_ACCESS_KEY_ID, RECORDING_S3_SECRET_ACCESS_KEY } =
    process.env;
  if (
    !RECORDING_S3_BUCKET ||
    !RECORDING_S3_REGION ||
    !RECORDING_S3_ACCESS_KEY_ID ||
    !RECORDING_S3_SECRET_ACCESS_KEY
  ) {
    throw new RecordingStorageConfigurationError();
  }

  return {
    bucket: RECORDING_S3_BUCKET,
    region: RECORDING_S3_REGION,
    accessKeyId: RECORDING_S3_ACCESS_KEY_ID,
    secretAccessKey: RECORDING_S3_SECRET_ACCESS_KEY,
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

export async function uploadStagedRecording(recording: {
  id: string;
  s3_key: string;
  name: string;
  mime_type: string;
}) {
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
  const { error } = await supabaseAdmin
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
    })
    .eq('id', recording.id);
  if (error) throw error;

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
