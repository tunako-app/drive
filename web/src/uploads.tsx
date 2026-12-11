import { useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { Drive } from './api';
import { useDrive } from './api';
import type { Folder } from './types';

export interface UploadItem {
  id: number;
  name: string;
  size: number;
  sent: number;
  state: 'uploading' | 'done' | 'error' | 'scanning';
  error?: string;
}

interface Ctx {
  items: UploadItem[];
  /** Uploads files into a folder; a relative path (a dropped folder) makes the sub-folders first. */
  upload(files: File[], folderId: string): void;
  clearDone(): void;
}

const UploadContext = createContext<Ctx | null>(null);
export const useUploads = () => {
  const c = useContext(UploadContext);
  if (!c) throw new Error('useUploads needs <UploadProvider>');
  return c;
};

const MAX_RETRIES = 5;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One resumable upload: start, send the chunks in order, and after a cut ask the server where it stands and
 * go on from `nextChunk` (a chunk already received is harmless). Works for any size: the browser only ever
 * holds one chunk.
 */
export async function sendResumable(
  drive: Drive,
  file: File,
  folderId: string,
  onProgress: (sent: number) => void,
): Promise<void> {
  const start = await drive.post<{ id: string; chunkSize: number }>('/api/uploads', {
    name: file.name,
    size: file.size,
    mimeType: file.type || 'application/octet-stream',
    folderId,
  });
  let next = 0;
  let retries = 0;
  const total = Math.ceil(file.size / start.chunkSize);
  while (next < total) {
    const from = next * start.chunkSize;
    try {
      const res = await drive.request(`/api/uploads/${start.id}/chunks/${next}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file.slice(from, from + start.chunkSize),
      });
      if (!res.ok && res.status !== 409) throw new Error(`chunk answered ${res.status}`);
      next = (await res.json()).nextChunk;
      onProgress(Math.min(file.size, next * start.chunkSize));
      retries = 0;
    } catch (err) {
      if (++retries > MAX_RETRIES) throw err;
      await wait(500 * 2 ** retries);
      next = (await drive.get<{ nextChunk: number }>(`/api/uploads/${start.id}`)).nextChunk;
    }
  }
  await drive.post(`/api/uploads/${start.id}/complete`);
}

export function UploadProvider({ children }: { children: ReactNode }) {
  const drive = useDrive();
  const qc = useQueryClient();
  const [items, setItems] = useState<UploadItem[]>([]);
  const seq = useRef(0);
  const folders = useRef(new Map<string, string>());

  const patch = useCallback((id: number, p: Partial<UploadItem>) => {
    setItems((all) => all.map((i) => (i.id === id ? { ...i, ...p } : i)));
  }, []);

  /** The folder a file lands in: `Dossier/Sous-dossier/x.pdf` creates the chain under the target. */
  const folderFor = useCallback(
    async (root: string, relative: string): Promise<string> => {
      const parts = relative.split('/').slice(0, -1);
      let parent = root;
      for (const name of parts) {
        const key = `${parent}/${name}`;
        let id = folders.current.get(key);
        if (!id) {
          id = (await drive.post<Folder>('/api/folders', { name, parentId: parent })).id;
          folders.current.set(key, id);
        }
        parent = id;
      }
      return parent;
    },
    [drive],
  );

  const upload = useCallback(
    (files: File[], folderId: string) => {
      for (const file of files) {
        const id = ++seq.current;
        setItems((all) => [...all, { id, name: file.name, size: file.size, sent: 0, state: 'uploading' }]);
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        void (async () => {
          try {
            const target = await folderFor(folderId, relative);
            await sendResumable(drive, file, target, (sent) => patch(id, { sent }));
            patch(id, { sent: file.size, state: 'done' });
            void qc.invalidateQueries({ queryKey: ['drive'] });
          } catch (err) {
            const status = (err as { status?: number }).status;
            const why =
              status === 413
                ? 'au-dessus de la limite par fichier'
                : status === 415
                  ? 'extension interdite'
                  : status === 507
                    ? 'quota atteint'
                    : 'envoi interrompu';
            patch(id, { state: 'error', error: `Refusé : ${why}` });
          }
        })();
      }
    },
    [drive, folderFor, patch, qc],
  );

  const value = useMemo<Ctx>(
    () => ({ items, upload, clearDone: () => setItems((all) => all.filter((i) => i.state === 'uploading')) }),
    [items, upload],
  );
  return <UploadContext.Provider value={value}>{children}</UploadContext.Provider>;
}
