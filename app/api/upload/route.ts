
import { NextRequest, NextResponse } from 'next/server';
import { v2 as cloudinary } from 'cloudinary';
import { jwtVerify } from 'jose';

export const runtime = 'nodejs';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const allowedTypes = [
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
];

export async function POST(req: NextRequest) {
  try {
    const key = process.env.LIVEKIT_API_KEY;
    const secret = process.env.LIVEKIT_API_SECRET;

    if (!key || !secret ||
        !process.env.CLOUDINARY_CLOUD_NAME ||
        !process.env.CLOUDINARY_API_KEY ||
        !process.env.CLOUDINARY_API_SECRET) {
      return NextResponse.json(
        { error: 'Server configuration is incomplete.' },
        { status: 503 }
      );
    }

    // Verify the LiveKit access token
    const authorization = req.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';

    if (!token) {
      return NextResponse.json(
        { error: 'Classroom authentication required.' },
        { status: 401 }
      );
    }

    const { payload } = await jwtVerify(
      token,
      new TextEncoder().encode(secret),
      { algorithms: ['HS256'], issuer: key }
    );

    const grant = payload.video as
      | { room?: string; roomJoin?: boolean }
      | undefined;

    let metadata: { role?: string } = {};

    try {
      metadata = JSON.parse(
        typeof payload.metadata === 'string' ? payload.metadata : '{}'
      );
    } catch {
      metadata = {};
    }

    if (
      !grant?.roomJoin ||
      !grant.room ||
      !['teacher', 'student'].includes(metadata.role || '')
    ) {
      return NextResponse.json(
        { error: 'You are not allowed to upload files.' },
        { status: 403 }
      );
    }

    const formData = await req.formData();
    const file = formData.get('file');
    const room = formData.get('room');

    if (room !== grant.room) {
      return NextResponse.json(
        { error: 'File upload room does not match your classroom.' },
        { status: 403 }
      );
    }

    if (!(file instanceof File) || !allowedTypes.includes(file.type)) {
      return NextResponse.json(
        { error: 'This file type is not allowed.' },
        { status: 400 }
      );
    }

    if (file.size > 10 * 1024 * 1024 || file.size === 0) {
      return NextResponse.json(
        { error: 'File must be smaller than 10 MB.' },
        { status: 400 }
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());

    const uploaded: any = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: `one-two-one-tuition/class-files/${String(grant.room).replace(/[^a-zA-Z0-9_-]/g, '_')}`,
          resource_type: 'auto',
          type: 'authenticated',
          use_filename: false,
          unique_filename: true,
        },
        (error, result) => {
          if (error || !result) reject(error || new Error('Upload failed'));
          else resolve(result);
        }
      );

      stream.end(buffer);
    });

    return NextResponse.json({
      success: true,
      file: {
        name: file.name,
        publicId: uploaded.public_id,
        size: uploaded.bytes,
        type: file.type,
        resourceType: uploaded.resource_type,
        format: uploaded.format,
      },
    });
  } catch (error) {
    console.error('Secure upload failed:', error);

    return NextResponse.json(
      { error: 'Upload failed. Please check your classroom connection.' },
      { status: 401 }
    );
  }
}
