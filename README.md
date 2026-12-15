# One Two One Tuition — Live Classroom

The classroom uses LiveKit for video, audio, screen sharing, and live chat. Supabase stores chat, classroom-file metadata, recording consent, and recording metadata. Google Drive is the private long-term store for class files and recordings.

## Required configuration

Copy `.env.example` to `.env.local` and set values privately. Do not commit `.env.local`, service-role keys, OAuth tokens, or S3 credentials.

- `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`: LiveKit project credentials.
- `ADMIN_ACCESS_CODE`: private admin code.
- Newly generated Meeting IDs are cryptographically random and are the shared invitation credential for teacher/student access. Share them only with the intended class participants.
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`: server-only Supabase credentials. Never use a `NEXT_PUBLIC_` prefix.
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_REDIRECT_URI`, `GOOGLE_DRIVE_FOLDER_ID`: OAuth 2.0 access to the private Drive folder.
- `CRON_SECRET`: random secret used by the scheduled Drive/recording cleanup endpoint.
- `RECORDING_S3_BUCKET`, `RECORDING_S3_REGION`, `RECORDING_S3_ACCESS_KEY_ID`, `RECORDING_S3_SECRET_ACCESS_KEY`, and optionally `RECORDING_S3_ENDPOINT`: private temporary storage for LiveKit Egress output before it is moved to Drive.

## Supabase setup

Apply [`supabase/migrations/202612150001_storage_and_recording_retention.sql`](./supabase/migrations/202612150001_storage_and_recording_retention.sql) to the project. It:

- Adds a five-day expiry default and lookup index to the existing `chat_messages` table.
- Creates private metadata and consent tables for class files and lecture recordings.
- Enables row-level security on the new tables; the application accesses them only through its server-side service-role client.
- Schedules chat deletion every five minutes, deleting only rows whose `expires_at` has passed.
- Schedules a call to the application cleanup endpoint for expired Drive files, expired recordings, and recording-upload retries.

The repository does not include the existing Supabase schema; the migration expects the documented `chat_messages` columns, including `created_at` and `attachment`, to already exist.

For the scheduled application cleanup, store the deployed application origin and the same `CRON_SECRET` value in Supabase Vault:

```sql
select vault.create_secret('https://YOUR-DEPLOYMENT.example', 'one-two-one-app-url');
select vault.create_secret('YOUR_CRON_SECRET', 'one-two-one-cron-secret');
```

Confirm both `pg_cron` and `pg_net` are enabled and inspect Supabase Cron for jobs named `one-two-one-expired-chat-cleanup` and `one-two-one-expired-drive-cleanup`. Chat cleanup is performed directly by Supabase Cron. Drive deletion and recording upload retry run through the authenticated `/api/cron/cleanup` route.

## Google Drive setup

1. Enable the Google Drive API in the Google Cloud project.
2. Configure an OAuth consent screen and OAuth client for the dedicated Drive account. Create an offline refresh token using the Drive scope `https://www.googleapis.com/auth/drive`; set the same redirect URI in Google Cloud and `GOOGLE_REDIRECT_URI`.
3. Create a private Drive folder, leave link sharing disabled, and set its ID as `GOOGLE_DRIVE_FOLDER_ID`. The OAuth user must have write access to this folder.
4. Put all OAuth values in server-only environment variables. The application refreshes access tokens server-side and never returns them or Drive URLs to the browser.

Class photos/documents are limited to 10 MB and an allowlist of image, PDF, and Office MIME types. The server verifies file signatures, stores the file in the private folder, and saves its Drive ID and meeting/uploader/expiry metadata in Supabase. Download/view requests stream through the server and require a matching signed LiveKit room token. Files have no participant-facing delete route and are permanently deleted by scheduled cleanup five days after upload.

## Lecture recording setup

LiveKit Egress does not upload directly to Google Drive. Recordings are therefore written to a private, temporary S3-compatible bucket and streamed server-side into Drive after the signed LiveKit `egress_ended` webhook.

1. Enable LiveKit Egress for the LiveKit project.
2. Configure a private S3 bucket and credentials with the minimum permissions required for LiveKit Egress to write recordings and for this server to read/delete those temporary objects.
3. Configure a bucket lifecycle rule to delete staging objects after 7 days, including abandoned uploads. Keep the bucket private and use server-side encryption.
4. Set the `RECORDING_S3_*` values in the server environment.
5. Add the deployed `https://YOUR-DEPLOYMENT.example/api/recording/webhook` endpoint to the LiveKit webhook configuration. Use the same LiveKit API key/secret as the server. Ensure `egress_ended`, `participant_joined`, `participant_left`, and `room_finished` events are delivered.
6. Configure the Supabase Vault cleanup secrets above so scheduled tasks retry incomplete uploads and delete expired Drive recordings.

Teacher and student must each explicitly consent in the classroom before recording starts. When both are connected and consented, the server automatically starts Egress; a signed `participant_joined` webhook also checks readiness and stops Egress if an unconsented teacher/student joins using a previously issued token. The room notice explains recording before the consent control is shown. Recording automatically stops when no teacher/student remains or LiveKit ends the room. Egress targets 640×360 at 24 fps. Recordings are available to participants of that exact meeting and are permanently deleted three days after upload. Failed Drive uploads are retried up to eight times; failed or abandoned temporary objects are removed by the bucket lifecycle rule.

## Run and verify locally

```powershell
npm.cmd install
npm.cmd run dev
```

Open the application on two devices. Join with names, the same Meeting ID, and the teacher/student roles. The Meeting ID is the participant invitation credential; anyone who obtains it can request a teacher or student token, so distribute it privately. Send a text message, rejoin from another device, and confirm only that Meeting ID's five-day history appears. Upload an allowed image/document, view/download it in the room, then test a different meeting cannot fetch it.

For a real Drive test, configure all Google OAuth values and the private folder, then upload and download an allowed file through the classroom UI. The integration is not considered operational until both operations succeed against the configured Drive account. For recording, also configure Egress, the staging bucket, and its webhook; consent on both devices, verify automatic start and stop, then verify the Drive recording and meeting scope. No end-to-end external service test has been performed by this repository setup.

Run local code checks:

```powershell
npx.cmd tsc --noEmit
npm.cmd run build
```

## Security and remaining limits

- Meeting IDs are shared bearer invitations, not per-user accounts. Anyone with an ID can select teacher or student; generated IDs are high entropy, but user-entered IDs may be guessable. Admin remains protected by `ADMIN_ACCESS_CODE`. Participant display names are user-entered; signed identities are server-generated.
- Existing Cloudinary-uploaded attachments are not migrated to Drive. New uploads use Drive; existing text history is retained subject to its expiry.
- Scheduled deletion runs every five minutes, so files/messages are not deleted before expiry but may remain for up to five minutes after the expiry timestamp.
- Real Drive upload/download and recording tests require the external setup above.
