import { type FormEvent, useCallback, useEffect, useState } from 'react';
import '@tunako/ui/styles.css';
import { bytes, date } from './format';

interface PublicLink {
  kind: 'file' | 'folder';
  name: string;
  mimeType?: string;
  size?: number;
  allowDownload: boolean;
  expiresAt: string | null;
  items?: Array<{ id: string; kind: 'file' | 'folder'; name: string; size?: number }>;
}

/** Calls a public endpoint of Drive (same origin as the page: Drive serves its own SPA). */
async function pub(path: string, password?: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (password) headers.set('X-Link-Password', password);
  return fetch(`/api/public${path}`, { ...init, headers });
}

function useGate(token: string, kind: 'links' | 'deposits') {
  const [password, setPassword] = useState('');
  const [state, setState] = useState<'loading' | 'password' | 'gone' | 'unknown' | 'ok'>('loading');
  const [data, setData] = useState<PublicLink | null>(null);
  const [folderId, setFolderId] = useState<string | undefined>();
  const load = useCallback(
    async (pw?: string, folder?: string) => {
      const res = await pub(`/${kind}/${token}${folder ? `?folderId=${folder}` : ''}`, pw);
      if (res.status === 200) {
        setData(await res.json());
        setState('ok');
      } else if (res.status === 401) setState('password');
      else if (res.status === 410) setState('gone');
      else setState('unknown');
    },
    [token, kind],
  );
  useEffect(() => {
    void load(undefined, folderId);
  }, [load, folderId]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void load(password, folderId);
  };
  return { state, data, password, setPassword, submit, folderId, setFolderId };
}

function Gate({ g, children }: { g: ReturnType<typeof useGate>; children: React.ReactNode }) {
  if (g.state === 'loading') return <p>Chargement…</p>;
  if (g.state === 'gone') return <p role="alert">Ce lien a expiré ou n'est plus actif.</p>;
  if (g.state === 'unknown') return <p role="alert">Ce lien n'existe pas.</p>;
  if (g.state === 'password') {
    return (
      <form onSubmit={g.submit}>
        <p>Ce lien est protégé par un mot de passe.</p>
        <label htmlFor="pw">Mot de passe</label>
        <input
          id="pw"
          className="tk-input"
          type="password"
          value={g.password}
          onChange={(e) => g.setPassword(e.target.value)}
        />
        <button type="submit" className="tk-btn tk-btn--primary">
          Ouvrir
        </button>
      </form>
    );
  }
  return <>{children}</>;
}

/** What somebody without an account sees at a read link: one file, or a folder to browse. */
export function PublicLinkPage({ token }: { token: string }) {
  const g = useGate(token, 'links');
  const download = async (fileId?: string, name?: string) => {
    const res = await pub(`/links/${token}/download${fileId ? `?fileId=${fileId}` : ''}`, g.password);
    if (!res.ok) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = name ?? g.data?.name ?? 'fichier';
    a.click();
  };
  return (
    <main className="tk-boot drv-public">
      <h1>Tunako Drive</h1>
      <Gate g={g}>
        {g.data && (
          <section>
            <h2>{g.data.name}</h2>
            <p className="tk-muted">
              {g.data.expiresAt ? `Lien valable jusqu'au ${date(g.data.expiresAt)}` : 'Lien sans date de fin'}
            </p>
            {g.data.kind === 'file' ? (
              <>
                <p>
                  {g.data.mimeType} · {bytes(g.data.size ?? 0)}
                </p>
                {g.data.allowDownload ? (
                  <button type="button" className="tk-btn tk-btn--primary" onClick={() => download()}>
                    Télécharger
                  </button>
                ) : (
                  <p className="tk-muted">Le téléchargement n'est pas autorisé.</p>
                )}
              </>
            ) : (
              <ul className="tk-list">
                {(g.data.items ?? []).map((i) => (
                  <li key={i.id}>
                    {i.kind === 'folder' ? (
                      <button
                        type="button"
                        className="tk-btn tk-btn--ghost"
                        onClick={() => g.setFolderId(i.id)}
                      >
                        {i.name}
                      </button>
                    ) : (
                      <>
                        {i.name} ({bytes(i.size ?? 0)}){' '}
                        {g.data?.allowDownload && (
                          <button
                            type="button"
                            className="tk-btn tk-btn--small"
                            onClick={() => download(i.id, i.name)}
                          >
                            Télécharger
                          </button>
                        )}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </Gate>
    </main>
  );
}

/** A deposit link: the visitor sees the folder's name and can add files, nothing else. */
export function DepositPage({ token }: { token: string }) {
  const g = useGate(token, 'deposits');
  const [sent, setSent] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const info = g.data as unknown as { folderName: string; expiresAt: string } | null;
  const onFiles = async (files: FileList | null) => {
    for (const file of [...(files ?? [])]) {
      const f = new FormData();
      f.append('file', file, file.name);
      const res = await pub(`/deposits/${token}`, g.password, { method: 'POST', body: f });
      if (res.ok) setSent((s) => [...s, file.name]);
      else
        setError(
          res.status === 413
            ? `${file.name} est trop volumineux.`
            : res.status === 415
              ? `${file.name} : ce type de fichier est refusé.`
              : `${file.name} n'a pas pu être déposé.`,
        );
    }
  };
  return (
    <main className="tk-boot drv-public">
      <h1>Tunako Drive</h1>
      <Gate g={g}>
        {info && (
          <section>
            <h2>Déposer des fichiers dans « {info.folderName} »</h2>
            <p className="tk-muted">
              Vous ne verrez pas le contenu du dossier. Dépôt possible jusqu'au {date(info.expiresAt)}.
            </p>
            <label htmlFor="deposit-files">Choisir des fichiers</label>
            <input id="deposit-files" type="file" multiple onChange={(e) => void onFiles(e.target.files)} />
            {error && (
              <p className="tk-error" role="alert">
                {error}
              </p>
            )}
            <ul className="tk-list">
              {sent.map((n) => (
                <li key={n}>{n} : déposé</li>
              ))}
            </ul>
          </section>
        )}
      </Gate>
    </main>
  );
}
