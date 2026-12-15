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

  if (
    !GOOGLE_CLIENT_ID ||
    !GOOGLE_CLIENT_SECRET ||
    !GOOGLE_REFRESH_TOKEN ||
    !GOOGLE_REDIRECT_URI ||
    !process.env.GOOGLE_DRIVE_FOLDER_ID
  ) {
    throw new GoogleDriveConfigurationError();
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
}) {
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
  });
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
    { fileId, alt: 'media' },
    { responseType: 'stream' }
  );
  return { data: response.data as Readable };
}

export async function deleteDriveFile(fileId: string) {
  const drive = getDriveClient();
  try {
    await drive.files.delete({ fileId });
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response
      ?.status;
    if (status !== 404 && status !== 410) throw error;
  }
}


