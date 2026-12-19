import 'server-only';
import { google } from 'googleapis';
import { Readable } from 'node:stream';

export class GoogleDriveConfigurationError extends Error {
  constructor() {
    super('Google Drive server configuration is incomplete.');
    this.name = 'GoogleDriveConfigurationError';
  }
}

export function assertDriveConfigured() {
  const {
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN,
    GOOGLE_REDIRECT_URI,
  } = process.env;

  const missing = [
    !GOOGLE_CLIENT_ID && 'GOOGLE_CLIENT_ID',
    !GOOGLE_CLIENT_SECRET && 'GOOGLE_CLIENT_SECRET',
    !GOOGLE_REFRESH_TOKEN && 'GOOGLE_REFRESH_TOKEN',
    !GOOGLE_REDIRECT_URI && 'GOOGLE_REDIRECT_URI',
    !process.env.GOOGLE_DRIVE_FOLDER_ID && 'GOOGLE_DRIVE_FOLDER_ID',
  ].filter(Boolean) as string[];
  if (missing.length) {
    const error = new GoogleDriveConfigurationError();
    Object.assign(error, { missingVariables: missing });
    throw error;
  }
}

function getDriveClient() {
  assertDriveConfigured();
  const {
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN,
    GOOGLE_REDIRECT_URI,
  } = process.env;
  const auth = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  return google.drive({ version: 'v3', auth });
}

export async function uploadDriveFile(input: {
  name: string;
  mimeType: string;
  body: Readable;
  appProperties?: Record<string, string>;
  size?: number;
  resumableUploadUrl?: string | null;
  resumableUploadOffset?: number | null;
  onSession?: (sessionUrl: string, offset: number) => Promise<void>;
  shouldContinue?: () => boolean;
}) {
  if (input.size && input.size > 0) {
    return uploadDriveFileResumable({
      ...input,
      size: input.size,
    });
  }

  const drive = getDriveClient();
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (!folderId) throw new GoogleDriveConfigurationError();
  const response = await drive.files.create({
    requestBody: {
      name: input.name,
      mimeType: input.mimeType,
      parents: [folderId],
      appProperties: input.appProperties,
    },
    supportsAllDrives: true,
    media: {
      mimeType: input.mimeType,
      body: input.body,
    },
    fields: 'id',
  });

  if (!response.data.id) {
    throw new Error('Google Drive did not return a file ID.');
  }

  return response.data.id;
}

async function uploadDriveFileResumable(input: {
  name: string;
  mimeType: string;
  body: Readable;
  appProperties?: Record<string, string>;
  size: number;
  resumableUploadUrl?: string | null;
  resumableUploadOffset?: number | null;
  onSession?: (sessionUrl: string, offset: number) => Promise<void>;
  shouldContinue?: () => boolean;
}) {
  if (input.shouldContinue && !input.shouldContinue()) {
    throw new Error('Upload lease is inactive.');
  }
  assertDriveConfigured();
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID!;
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
  auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
  const access = await auth.getAccessToken();
  if (!access.token) throw new Error('Google OAuth did not return an access token.');

  let uploadUrl = input.resumableUploadUrl || '';
  if (!uploadUrl) {
    const initiate = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${access.token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': input.mimeType,
          'X-Upload-Content-Length': String(input.size),
        },
        body: JSON.stringify({
          name: input.name,
          mimeType: input.mimeType,
          parents: [folderId],
          appProperties: input.appProperties,
        }),
      }
    );
    if (!initiate.ok) {
      throw new Error(`Google Drive resumable upload could not start (HTTP ${initiate.status}).`);
    }
    uploadUrl = initiate.headers.get('location') || '';
    if (!uploadUrl) throw new Error('Google Drive resumable upload has no session URL.');
  }
  let start = input.resumableUploadOffset || 0;
  await input.onSession?.(uploadUrl, start);
  const chunkSize = 8 * 1024 * 1024;
  let pending = Buffer.alloc(0);
  let streamOffset = 0;
  for await (const value of input.body) {
    const block = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const blockStart = streamOffset;
    const keepFrom = start > blockStart
      ? Math.min(Math.max(start - blockStart, 0), block.length)
      : 0;
    streamOffset += block.length;
    if (keepFrom >= block.length) continue;
    pending = Buffer.concat([pending, block.subarray(keepFrom)]);
    while (pending.length >= chunkSize) {
      if (input.shouldContinue && !input.shouldContinue()) {
        throw new Error('Upload lease is inactive.');
      }
      const chunk = pending.subarray(0, chunkSize);
      pending = pending.subarray(chunkSize);
      const result = await sendResumableChunk(uploadUrl, chunk, start, input.size);
      start = result.offset;
      await input.onSession?.(uploadUrl, start);
      if (result.fileId) return result.fileId;
    }
  }

  if (pending.length > 0) {
    if (input.shouldContinue && !input.shouldContinue()) {
      throw new Error('Upload lease is inactive.');
    }
    const result = await sendResumableChunk(uploadUrl, pending, start, input.size);
    if (result.fileId) return result.fileId;
  }

  if (start === input.size) {
    const status = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Length': '0', 'Content-Range': `bytes */${input.size}` },
    });
    if (status.ok) {
      const result = (await status.json()) as { id?: string };
      if (result.id) return result.id;
    }
  }
  throw new Error('Google Drive resumable upload ended before completion.');
}

function parseUploadRange(header: string | null) {
  if (!header) return null;
  const match = header.match(/bytes=(?:0-(\d+)|\*\/(\d+))/i);
  if (!match) return null;
  if (match[2]) return Number(match[2]);
  return match[1] ? Number(match[1]) + 1 : null;
}

async function queryResumableOffset(uploadUrl: string, size: number) {
  const response = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Length': '0', 'Content-Range': `bytes */${size}` },
  });
  return parseUploadRange(response.headers.get('range'));
}

async function sendResumableChunk(
  uploadUrl: string,
  chunk: Buffer,
  start: number,
  size: number
) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(chunk.length),
          'Content-Range': `bytes ${start}-${start + chunk.length - 1}/${size}`,
        },
        body: chunk as unknown as BodyInit,
      });
      if (response.status === 308) {
        const confirmed = parseUploadRange(response.headers.get('range'));
        if (confirmed !== null) return { offset: confirmed, fileId: null };
        const queried = await queryResumableOffset(uploadUrl, size);
        if (queried !== null) return { offset: queried, fileId: null };
        throw new Error('Google Drive resumable upload returned 308 without a usable Range.');
      }
      if (response.ok) {
        const result = (await response.json()) as { id?: string };
        return { offset: start + chunk.length, fileId: result.id || null };
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }
      throw new Error(`Google Drive resumable upload failed (HTTP ${response.status}).`);
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw new Error('Google Drive resumable upload chunk retries exhausted.');
}

export async function findDriveFileByAppProperty(
  key: string,
  value: string
): Promise<string | null> {
  const drive = getDriveClient();
  const escapedValue = value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const escapedKey = key.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const response = await drive.files.list({
    q: `trashed = false and '${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and appProperties has { key='${escapedKey}' and value='${escapedValue}' }`,
    fields: 'files(id)',
    pageSize: 1,
    supportsAllDrives: true,
  });
  return response.data.files?.[0]?.id || null;
}

export async function setDriveFileAppProperties(
  fileId: string,
  appProperties: Record<string, string>
) {
  const drive = getDriveClient();
  await drive.files.update({
    fileId,
    requestBody: { appProperties },
    fields: 'id',
    supportsAllDrives: true,
  });
}

export async function verifyDriveFile(fileId: string) {
  const drive = getDriveClient();
  const response = await drive.files.get({
    fileId,
    fields: 'id',
    supportsAllDrives: true,
  });
  if (!response.data.id) {
    throw new Error('Google Drive did not confirm the uploaded file.');
  }
  return response.data.id;
}

export async function uploadOrUpdateTextFile(input: {
  existingFileId?: string | null;
  name: string;
  text: string;
  appProperties?: Record<string, string>;
}) {
  const drive = getDriveClient();
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (!folderId) throw new GoogleDriveConfigurationError();
  const body = Buffer.from(input.text);

  if (input.existingFileId) {
    const response = await drive.files.update({
      fileId: input.existingFileId,
      requestBody: {
        name: input.name,
        mimeType: 'application/json',
        appProperties: input.appProperties,
      },
      media: {
        mimeType: 'application/json',
        body: Readable.from([body]),
      },
      supportsAllDrives: true,
      fields: 'id',
    });
    if (!response.data.id) {
      throw new Error('Google Drive did not confirm the updated chat archive file.');
    }
    return response.data.id;
  }

  const response = await drive.files.create({
    requestBody: {
      name: input.name,
      mimeType: 'application/json',
      parents: [folderId],
      appProperties: input.appProperties,
    },
    media: {
      mimeType: 'application/json',
      body: Readable.from([body]),
    },
    supportsAllDrives: true,
    fields: 'id',
  });
  if (!response.data.id) {
    throw new Error('Google Drive did not return a chat archive file ID.');
  }
  return response.data.id;
}

export async function listExpiredTaggedDriveFiles(now = new Date()) {
  const drive = getDriveClient();
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (!folderId) throw new GoogleDriveConfigurationError();
  const expired: string[] = [];
  let pageToken: string | undefined;

  do {
    const response = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, appProperties)',
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
    });
    for (const file of response.data.files || []) {
      const fileId = file.id;
      const expiresAt = file.appProperties?.ott_expires_at;
      if (fileId && expiresAt && Date.parse(expiresAt) <= now.getTime()) {
        expired.push(fileId);
      }
    }
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  return expired;
}

export async function downloadDriveFile(fileId: string) {
  const drive = getDriveClient();
  const response = await drive.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream' }
  );
  return { data: response.data as Readable };
}

export async function deleteDriveFile(fileId: string) {
  const drive = getDriveClient();
  try {
    await drive.files.delete({ fileId, supportsAllDrives: true });
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response
      ?.status;
    if (status !== 404 && status !== 410) throw error;
  }
}


