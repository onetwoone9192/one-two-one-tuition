CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

UPDATE public.chat_messages
SET expires_at = created_at + interval '5 days'
WHERE expires_at IS NULL;

ALTER TABLE public.chat_messages
  ALTER COLUMN expires_at SET DEFAULT (now() + interval '5 days');

CREATE INDEX IF NOT EXISTS chat_messages_meeting_expiry_idx
  ON public.chat_messages (meeting_id, expires_at, created_at);

ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.classroom_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id text NOT NULL,
  drive_file_id text NOT NULL UNIQUE,
  name text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  uploader_identity text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS classroom_files_meeting_expiry_idx
  ON public.classroom_files (meeting_id, expires_at);

ALTER TABLE public.classroom_files ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.recording_consents (
  meeting_id text NOT NULL,
  participant_identity text NOT NULL,
  participant_role text NOT NULL CHECK (participant_role IN ('teacher', 'student')),
  consented_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (meeting_id, participant_identity)
);

ALTER TABLE public.recording_consents ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.lecture_recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id text NOT NULL,
  egress_id text UNIQUE,
  drive_file_id text UNIQUE,
  s3_key text NOT NULL,
  name text NOT NULL,
  mime_type text NOT NULL DEFAULT 'video/mp4',
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes > 0),
  initiated_by text NOT NULL,
  status text NOT NULL CHECK (
    status IN (
      'starting',
      'recording',
      'stopping',
      'upload_pending',
      'uploading',
      'available',
      'failed'
    )
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text,
  next_attempt_at timestamptz,
  upload_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_at timestamptz,
  expires_at timestamptz
);

CREATE INDEX IF NOT EXISTS lecture_recordings_meeting_expiry_idx
  ON public.lecture_recordings (meeting_id, status, expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS lecture_recordings_one_active_per_meeting_idx
  ON public.lecture_recordings (meeting_id)
  WHERE status IN ('starting', 'recording', 'stopping');

ALTER TABLE public.lecture_recordings ENABLE ROW LEVEL SECURITY;

GRANT ALL ON TABLE public.classroom_files TO service_role;
GRANT ALL ON TABLE public.recording_consents TO service_role;
GRANT ALL ON TABLE public.lecture_recordings TO service_role;
GRANT ALL ON TABLE public.chat_messages TO service_role;

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname IN (
  'one-two-one-expired-chat-cleanup',
  'one-two-one-expired-drive-cleanup'
);

SELECT cron.schedule(
  'one-two-one-expired-chat-cleanup',
  '*/5 * * * *',
  $job$
    DELETE FROM public.chat_messages
    WHERE expires_at IS NOT NULL
      AND expires_at <= now();
  $job$
);

SELECT cron.schedule(
  'one-two-one-expired-drive-cleanup',
  '*/5 * * * *',
  $job$
    SELECT net.http_post(
      url := settings.app_url || '/api/cron/cleanup',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || settings.cron_secret,
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb
    )
    FROM (
      SELECT
        max(decrypted_secret) FILTER (
          WHERE name = 'one-two-one-app-url'
        ) AS app_url,
        max(decrypted_secret) FILTER (
          WHERE name = 'one-two-one-cron-secret'
        ) AS cron_secret
      FROM vault.decrypted_secrets
    ) AS settings
    WHERE settings.app_url IS NOT NULL
      AND settings.cron_secret IS NOT NULL;
  $job$
);
