'use client';

import { useCallback, useEffect, useState } from 'react';

type Recording = {
  id: string;
  name: string;
  created_at: string;
  uploaded_at: string | null;
  expires_at: string | null;
};

type RecordingStatus = {
  active: { id: string; status: string } | null;
  recordings: Recording[];
  lastFailure: string | null;
};

export default function RecordingControls({
  token,
  meetingId,
  role,
}: {
  token: string;
  meetingId: string;
  role: string;
}) {
  const [consented, setConsented] = useState(false);
  const [status, setStatus] = useState<RecordingStatus>({
    active: null,
    recordings: [],
    lastFailure: null,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadStatus = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/recording?meeting=${encodeURIComponent(meetingId)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        }
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Recording status failed.');
      setStatus(data);
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : 'Unable to load recording status.'
      );
    }
  }, [meetingId, token]);

  useEffect(() => {
    void loadStatus();
    const timer = window.setInterval(() => void loadStatus(), 1000);
    return () => window.clearInterval(timer);
  }, [loadStatus]);

  async function sendAction(action: 'consent' | 'start' | 'stop') {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/recording', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action,
          meetingId,
          ...(action === 'consent' ? { consent: true } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Recording request failed.');
      if (action === 'consent') setConsented(true);
      await loadStatus();
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : 'Recording request failed.'
      );
    } finally {
      setBusy(false);
    }
  }

  async function downloadRecording(recording: Recording) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/download', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ fileId: recording.id, kind: 'recording' }),
      });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Recording download failed.');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = recording.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (downloadError) {
      setError(
        downloadError instanceof Error
          ? downloadError.message
          : 'Recording download failed.'
      );
    } finally {
      setBusy(false);
    }
  }

  const activeStatus = status.active?.status || '';
  const isRecording = ['starting', 'recording', 'stopping'].includes(activeStatus);

  return (
    <section
      style={{
        padding: '10px 18px',
        background: '#142640',
        color: '#eaf1fb',
        fontSize: 12,
      }}
      aria-label="Lecture recording controls"
    >
      <p style={{ margin: '0 0 8px' }}>
        Recording is optional. The teacher can start only after every connected
        teacher and student gives consent. Recordings are retained for 3 days.
      </p>
      {status.active && (
        <p role="status" style={{ color: '#ff7777', fontWeight: 700, margin: '4px 0 8px' }}>
          {activeStatus === 'starting'
            ? '● RECORDING STARTING'
            : activeStatus === 'recording' || activeStatus === 'stopping'
              ? '● RECORDING IN PROGRESS — audio and video are being recorded'
              : 'Recording finished; securely transferring it to Drive…'}
        </p>
      )}
      {!consented ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void sendAction('consent')}
        >
          {busy ? 'Saving consent…' : 'I consent to this class being recorded'}
        </button>
      ) : (
        <span role="status">Recording consent saved for this session.</span>
      )}
      {role === 'teacher' && (
        <span style={{ marginLeft: 12 }}>
          {!status.active ? (
            <button
              type="button"
              disabled={!consented || busy}
              onClick={() => void sendAction('start')}
            >
              Start recording
            </button>
          ) : activeStatus === 'recording' ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void sendAction('stop')}
            >
              Stop recording
            </button>
          ) : (
            <button type="button" disabled>
              {isRecording ? 'Recording…' : 'Finalizing recording…'}
            </button>
          )}
        </span>
      )}
      {error && <p role="alert" style={{ color: '#ffaaaa' }}>{error}</p>}
      {status.lastFailure && (
        <p role="alert" style={{ color: '#ffaaaa' }}>
          {status.lastFailure}
        </p>
      )}
      {status.recordings.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <b>Available class recordings</b>
          {status.recordings.map((recording) => (
            <div key={recording.id} style={{ marginTop: 4 }}>
              <span>{recording.name}</span>{' '}
              <button
                type="button"
                disabled={busy}
                onClick={() => void downloadRecording(recording)}
              >
                View / Download
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
