
'use client';

import { useEffect, useRef, useState } from 'react';
import { useChat } from '@livekit/components-react';

type FileInfo = {
  type: 'file';
  name: string;
  publicId: string;
  resourceType: 'image' | 'raw';
  format: string;
  size: number;
  mimeType: string;
};

const FILE_PREFIX = '__OTT_FILE__:';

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

export default function ClassChat({
  token,
  room,
  role,
}: {
  token: string;
  room: string;
  role: string;
}) {
  const { chatMessages, send, isSending } = useChat();
  const [message, setMessage] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [downloadUrls, setDownloadUrls] = useState<Record<string, string>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages]);

  // Secure download links for files shared in this room
  useEffect(() => {
    let cancelled = false;

    async function loadFileLinks() {
      for (const msg of chatMessages) {
        if (!msg.message.startsWith(FILE_PREFIX)) continue;

        try {
          const info = JSON.parse(
            msg.message.slice(FILE_PREFIX.length)
          ) as FileInfo;

          const id = info.publicId;
          if (downloadUrls[id]) continue;

          const response = await fetch('/api/download', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              publicId: info.publicId,
              resourceType: info.resourceType,
              format: info.format,
            }),
          });

          const data = await response.json();

          if (response.ok && data.downloadUrl && !cancelled) {
            setDownloadUrls((old) => ({
              ...old,
              [id]: data.downloadUrl,
            }));
          }
        } catch (err) {
          console.error('File link error:', err);
        }
      }
    }

    loadFileLinks();

    return () => {
      cancelled = true;
    };
  }, [chatMessages, token]);

  async function sendMessage(e: React.FormEvent) {
    e.preventDefault();

    const text = message.trim();
    if (!text || isSending || role === 'admin') return;

    setError('');

    try {
      await send(text);
      setMessage('');
    } catch {
      setError('Message send nahi hua. Connection check karo.');
    }
  }

  async function uploadFile(file?: File) {
    if (!file || role === 'admin') return;

    setError('');

    if (!allowedTypes.includes(file.type)) {
      setError('Ye file type allowed nahi hai.');
      return;
    }

    if (file.size > 10 * 1024 * 1024 || file.size === 0) {
      setError('File 10 MB se chhoti honi chahiye.');
      return;
    }

    setUploading(true);

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('room', room);

      const response = await fetch('/api/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: formData,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'File upload failed.');
      }

      const fileInfo: FileInfo = {
        type: 'file',
        name: data.file.name,
        publicId: data.file.publicId,
        resourceType: data.file.resourceType,
        format: data.file.format,
        size: data.file.size,
        mimeType: data.file.type,
      };

      await send(FILE_PREFIX + JSON.stringify(fileInfo));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'File upload nahi hua.'
      );
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  function renderMessage(msg: (typeof chatMessages)[number], index: number) {
    const isOwnMessage = msg.from?.identity === undefined
      ? false
      : msg.from.identity.includes(role + '-');

    if (msg.message.startsWith(FILE_PREFIX)) {
      try {
        const info = JSON.parse(
          msg.message.slice(FILE_PREFIX.length)
        ) as FileInfo;

        const url = downloadUrls[info.publicId];
        const isImage = info.mimeType.startsWith('image/');

        return (
          <div className="ott-file-card" key={msg.id || index}>
            <div>📎 <b>{info.name}</b></div>
            <small>{(info.size / 1024).toFixed(1)} KB</small>

            {isImage && url && (
              <img
                src={url}
                alt={info.name}
                style={{
                  display: 'block',
                  maxWidth: '100%',
                  maxHeight: 180,
                  objectFit: 'contain',
                  marginTop: 8,
                  borderRadius: 8,
                }}
              />
            )}

            {url ? (
              <a href={url} target="_blank" rel="noreferrer">
                Open / Download
              </a>
            ) : (
              <small>Preparing secure file link…</small>
            )}
          </div>
        );
      } catch {
        return <div key={msg.id || index}>Attachment could not be displayed.</div>;
      }
    }

    return (
      <div
        key={msg.id || index}
        className={`ott-message ${isOwnMessage ? 'own' : ''}`}
      >
        <small>{msg.from?.name || msg.from?.identity || 'Participant'}</small>
        <div>{msg.message}</div>
      </div>
    );
  }

  return (
    <aside className="ott-chat">
      <div className="ott-chat-header">
        <b>Class Chat</b>
        <small>{role === 'admin' ? 'View only' : 'Teacher & Student'}</small>
      </div>

      <div className="ott-chat-messages">
        {chatMessages.map(renderMessage)}
        <div ref={bottomRef} />
      </div>

      {error && <div className="ott-chat-error">{error}</div>}

      {role !== 'admin' && (
        <>
          <form className="ott-chat-form" onSubmit={sendMessage}>
            <input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Type a message..."
              disabled={uploading || isSending}
            />
            <button type="submit" disabled={!message.trim() || isSending}>
              Send
            </button>
          </form>

          <div className="ott-chat-attach">
            <input
              ref={fileInput}
              type="file"
              accept="image/jpeg,image/png,image/webp,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
              hidden
              onChange={(e) => uploadFile(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInput.current?.click()}
            >
              {uploading ? 'Uploading…' : '📎 Attach photo / file'}
            </button>
            <small>Maximum file size: 10 MB</small>
          </div>
        </>
      )}
    </aside>
  );
}
