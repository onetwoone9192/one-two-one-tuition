import 'server-only';
import { jwtVerify } from 'jose';
import { NextRequest } from 'next/server';

export type ClassroomRole = 'teacher' | 'student';
export type ViewerRole = ClassroomRole | 'admin';

export type VerifiedParticipant = {
  identity: string;
  name: string;
  role: ViewerRole;
  meetingId: string;
};

export class ParticipantAuthError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 = 401
  ) {
    super(message);
    this.name = 'ParticipantAuthError';
  }
}

export async function verifyParticipant(
  request: NextRequest,
  meetingId?: string,
  options: { allowAdmin?: boolean } = {}
): Promise<VerifiedParticipant> {
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : '';
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;

  if (!token || !apiKey || !apiSecret) {
    throw new ParticipantAuthError('Classroom authentication required.');
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(token, new TextEncoder().encode(apiSecret), {
      algorithms: ['HS256'],
      issuer: apiKey,
    }));
  } catch {
    throw new ParticipantAuthError('Invalid classroom authentication.');
  }

  const grant = payload.video as
    | { room?: string; roomJoin?: boolean }
    | undefined;
  let metadata: { role?: string; displayName?: string } = {};

  try {
    metadata =
      typeof payload.metadata === 'string'
        ? JSON.parse(payload.metadata)
        : {};
  } catch {
    throw new ParticipantAuthError('Invalid participant claims.');
  }

  if (
    !payload.sub ||
    grant?.roomJoin !== true ||
    !grant.room ||
    (meetingId !== undefined && grant.room !== meetingId) ||
    !(
      ['teacher', 'student'].includes(metadata.role || '') ||
      (options.allowAdmin && metadata.role === 'admin')
    )
  ) {
    throw new ParticipantAuthError('Classroom access denied.', 403);
  }

  return {
    identity: payload.sub,
    name: metadata.displayName || payload.sub,
    role: metadata.role as ViewerRole,
    meetingId: grant.room,
  };
}

export function authErrorResponse(error: unknown) {
  if (error instanceof ParticipantAuthError) {
    return {
      error: error.message,
      status: error.status,
    };
  }

  return {
    error: 'Unable to verify classroom access.',
    status: 500,
  };
}
