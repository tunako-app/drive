import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AppMark, Discussion, LinksPanel, useApps, useDirectory } from '@tunako/react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useDrive } from './api';
import { ACTIONS, bytes, dateTime, kindOf } from './format';
import { ShareDialog } from './share';
import type { Activity, DriveFile, FileLock, Folder, Share, Version } from './types';

/** The preview: the browser cannot send the token itself, so the bytes come through a blob URL. */
function Preview({ file }: { file: DriveFile }) {
  const drive = useDrive();
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const mime = file.mimeType;
  const previewable =
    mime.startsWith('image/') ||
    mime === 'application/pdf' ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('text/');
  const blocked = file.scanStatus === 'infected';
  const { id, version } = file;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` makes a new version reload the preview
  useEffect(() => {
    if (!previewable || blocked) return;
    let live: string | null = null;
    let gone = false;
    void (async () => {
      if (mime.startsWith('text/')) {
        const res = await drive.request(`/api/files/${id}/content`);
        if (!gone && res.ok) setText((await res.text()).slice(0, 200_000));
        return;
      }
      live = await drive.blobUrl(`/api/files/${id}/download`);
      if (gone) URL.revokeObjectURL(live);
      else setUrl(live);
    })().catch(() => undefined);
    return () => {
      gone = true;
      if (live) URL.revokeObjectURL(live);
    };
  }, [drive, id, mime, previewable, blocked, version]);

  if (blocked)
    return (
      <div className="drv-preview drv-preview--none">
        Ce fichier est en quarantaine : l'aperçu et le téléchargement sont bloqués.
      </div>
    );
  if (!previewable)
    return (
      <div className="drv-preview drv-preview--none">
        Aperçu indisponible pour ce type de fichier. Téléchargez-le pour l'ouvrir.
      </div>
    );
  return (
    <div className="drv-preview" data-testid="preview">
      {mime.startsWith('image/') && url && <img src={url} alt={file.name} />}
      {mime === 'application/pdf' && url && <iframe src={url} title={`Aperçu de ${file.name}`} />}
      {mime.startsWith('video/') && url && (
        // biome-ignore lint/a11y/useMediaCaption: user files come without caption tracks
        <video src={url} controls aria-label={file.name} />
      )}
      {mime.startsWith('audio/') && url && (
        // biome-ignore lint/a11y/useMediaCaption: user files come without caption tracks
        <audio src={url} controls aria-label={file.name} />
      )}
      {text !== null && <pre>{text}</pre>}
    </div>
  );
}

/** A file open: preview on the left; discussion, details, access, versions, activity and links on the right. */
export function FilePage() {
  const { id = '' } = useParams();
  const drive = useDrive();
  const qc = useQueryClient();
  const { isEnabled, apps } = useApps();
  const { nameOf } = useDirectory();
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const file = useQuery({
    queryKey: ['drive', 'file', id],
    queryFn: () => drive.get<DriveFile>(`/api/files/${id}`),
  });
  const folder = useQuery({
    queryKey: ['drive', 'folder', file.data?.folderId],
    enabled: !!file.data,
    queryFn: () => drive.get<Folder>(`/api/folders/${file.data?.folderId}`),
  });
  const versions = useQuery({
    queryKey: ['drive', 'versions', id],
    queryFn: () => drive.get<Version[]>(`/api/files/${id}/versions`),
  });
  const locks = useQuery({
    queryKey: ['drive', 'locks', id],
    queryFn: () => drive.get<FileLock[]>(`/api/files/${id}/locks`),
  });
  const shares = useQuery({
    queryKey: ['drive', 'shares', id],
    queryFn: () => drive.get<Share[]>(`/api/files/${id}/shares`),
    retry: false,
  });
  const activity = useQuery({
    queryKey: ['drive', 'activity', id],
    queryFn: () => drive.get<{ items: Activity[] }>(`/api/files/${id}/activity`),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['drive'] });
  const restore = useMutation({
    mutationFn: (v: number) => drive.post(`/api/files/${id}/versions/${v}/restore`),
    onSuccess: refresh,
    onError: () => setError('Restauration refusée'),
  });
  const name = useMutation({
    mutationFn: (p: { v: number; label: string }) =>
      drive.patch(`/api/files/${id}/versions/${p.v}`, { label: p.label || null }),
    onSuccess: refresh,
  });
  const rename = useMutation({
    mutationFn: (n: string) => drive.patch(`/api/files/${id}`, { name: n }),
    onSuccess: refresh,
    onError: () => setError('Renommage refusé'),
  });
  const tag = useMutation({
    mutationFn: (tags: string[]) => drive.put(`/api/files/${id}/tags`, { tags }),
    onSuccess: refresh,
  });

  if (file.isError) {
    return (
      <section>
        <h1>Accès refusé</h1>
        <p className="tk-muted">
          Vous n'avez pas accès à ce fichier, ou il n'existe pas. Le propriétaire peut vous le partager.
        </p>
        <RequestAccess id={id} />
      </section>
    );
  }
  const f = file.data;
  if (!f) return <p className="tk-muted">Chargement…</p>;
  const docs = isEnabled('docs') ? apps.find((a) => a.id === 'docs') : undefined;
  // A lock with readOnly refuses every new version, so restoring one (which makes a new version) is refused too.
  const frozen = (locks.data ?? []).some((l) => l.readOnly);
  const inline = (v: Version) => (
    <li key={v.version} className="drv-version">
      <strong>Version {v.version}</strong>{' '}
      {v.version === f.version && <span className="tk-badge">Actuelle</span>}
      {v.label && <span className="tk-badge">Nommée : « {v.label} »</span>}
      {(locks.data ?? [])
        .filter((l) => l.version === v.version)
        .map((l) => (
          <span key={l.id} className="tk-badge" title="Cette version ne sera jamais supprimée.">
            {l.reason === 'signed-evidence' ? 'Figée : document signé' : 'Figée : signature en cours'}
          </span>
        ))}
      <div className="tk-muted">
        {nameOf(v.createdBy)} · {dateTime(v.createdAt)} · {bytes(v.size)}
      </div>
      <button
        type="button"
        className="tk-btn tk-btn--ghost tk-btn--small"
        onClick={() => {
          const l = prompt('Nom de la version', v.label ?? '');
          if (l !== null) name.mutate({ v: v.version, label: l });
        }}
      >
        Nommer
      </button>
      {v.version !== f.version && !frozen && (
        <button
          type="button"
          className="tk-btn tk-btn--ghost tk-btn--small"
          onClick={() => restore.mutate(v.version)}
        >
          Restaurer
        </button>
      )}
      <button
        type="button"
        className="tk-btn tk-btn--ghost tk-btn--small"
        onClick={() => void drive.save(`/api/files/${id}/versions/${v.version}/download`, f.name)}
      >
        Télécharger
      </button>
    </li>
  );

  return (
    <section aria-labelledby="file-title" className="drv-file">
      <nav aria-label="Fil d'Ariane" className="drv-crumbs">
        <Link to={`/f/${f.folderId}`}>{folder.data?.name ?? 'Dossier'}</Link>
      </nav>
      <div className="drv-head">
        <div>
          <h1 id="file-title">{f.name}</h1>
          <p className="drv-badges">
            {(shares.data ?? []).length > 0 && <span className="tk-badge">Partagé</span>}
            {f.ocrStatus === 'done' && <span className="tk-badge">Texte reconnu</span>}
            {f.ocrStatus === 'pending' && <span className="tk-badge">Reconnaissance du texte en cours</span>}
            <span className="tk-badge">
              {f.scanStatus === 'clean'
                ? 'Analysé : aucun risque'
                : f.scanStatus === 'infected'
                  ? 'En quarantaine'
                  : f.scanStatus === 'pending'
                    ? 'Analyse en cours'
                    : f.scanStatus === 'failed'
                      ? 'Analyse impossible'
                      : 'Non analysé (antivirus non configuré)'}
            </span>
          </p>
        </div>
        <div className="drv-head__actions">
          <button
            type="button"
            className="tk-btn"
            onClick={() => void drive.save(`/api/files/${id}/download`, f.name)}
            disabled={f.scanStatus === 'infected'}
          >
            Télécharger
          </button>
          {docs && (
            <a className="tk-btn" href={`${docs.url}/r/${f.urn}`}>
              <AppMark app="docs" size={16} /> Ouvrir dans Docs
            </a>
          )}
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => setSharing(true)}>
            Partager
          </button>
        </div>
      </div>
      {error && (
        <p className="tk-error" role="alert">
          {error}
        </p>
      )}
      <div className="drv-file__cols">
        <Preview file={f} />
        <aside className="drv-file__side">
          <Discussion urn={f.urn} />
          <section aria-labelledby="details-title">
            <h2 id="details-title" className="tk-links__title">
              Détails
            </h2>
            <dl className="drv-details">
              <dt>Type</dt>
              <dd>
                {kindOf(f.mimeType, f.name)} · {f.mimeType}
              </dd>
              <dt>Taille</dt>
              <dd>{bytes(f.size)}</dd>
              <dt>Emplacement</dt>
              <dd>{folder.data?.name}</dd>
              <dt>Créé</dt>
              <dd>
                {dateTime(f.createdAt)} par {nameOf(f.ownerId)}
              </dd>
              <dt>Modifié</dt>
              <dd>{dateTime(f.updatedAt)}</dd>
              <dt>Étiquettes</dt>
              <dd>
                {f.tags.map((t) => (
                  <span key={t} className="tk-badge drv-tag">
                    {t}
                  </span>
                ))}
                <button
                  type="button"
                  className="tk-btn tk-btn--ghost tk-btn--small"
                  onClick={() => {
                    const v = prompt('Étiquettes, séparées par des virgules', f.tags.join(', '));
                    if (v !== null)
                      tag.mutate(
                        v
                          .split(',')
                          .map((t) => t.trim())
                          .filter(Boolean),
                      );
                  }}
                >
                  Modifier
                </button>
              </dd>
            </dl>
            <button
              type="button"
              className="tk-btn tk-btn--small"
              onClick={() => {
                const n = prompt('Nouveau nom', f.name);
                if (n) rename.mutate(n);
              }}
            >
              Renommer
            </button>
          </section>
          <section aria-labelledby="access-title">
            <h2 id="access-title" className="tk-links__title">
              Qui a accès
            </h2>
            {shares.isError ? (
              <p className="tk-muted">Seul le propriétaire voit la liste des accès.</p>
            ) : (
              <ul className="tk-list">
                {(shares.data ?? []).map((s) => (
                  <li key={`${s.kind}${s.id}${s.inheritedFromUrn}`}>
                    {s.kind === 'team' ? `Équipe ${s.id}` : nameOf(s.id)}{' '}
                    <span className="tk-badge">
                      {s.role === 'owner' ? 'Propriétaire' : s.role === 'editor' ? 'Éditeur' : 'Lecteur'}
                    </span>
                    <div className="tk-muted">
                      {s.inheritedFromUrn ? 'Hérité du dossier' : 'Accès direct'}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <button type="button" className="tk-btn tk-btn--small" onClick={() => setSharing(true)}>
              Gérer l'accès
            </button>
          </section>
          <section aria-labelledby="versions-title">
            <h2 id="versions-title" className="tk-links__title">
              Versions
            </h2>
            <ul className="tk-list" data-testid="versions">
              {(versions.data ?? []).map(inline)}
            </ul>
            <p className="tk-muted">
              {versions.data?.length ?? 0} version(s) conservée(s). Une version nommée ou figée n'expire pas.
              {frozen && " Une signature protège ce fichier : il n'accepte aucune nouvelle version."}
            </p>
          </section>
          <section aria-labelledby="activity-title">
            <h2 id="activity-title" className="tk-links__title">
              Activité
            </h2>
            <ul className="tk-list">
              {(activity.data?.items ?? []).map((a) => (
                <li key={a.id}>
                  <strong>{a.actorId ? nameOf(a.actorId) : 'Une personne extérieure'}</strong>{' '}
                  {ACTIONS[a.action] ?? a.action}
                  <div className="tk-muted">{dateTime(a.at)}</div>
                </li>
              ))}
            </ul>
          </section>
          <LinksPanel urn={f.urn} />
        </aside>
      </div>
      {sharing && (
        <ShareDialog kind="file" id={id} name={f.name} urn={f.urn} onClose={() => setSharing(false)} />
      )}
    </section>
  );
}

/** "Access denied" is not a dead end: the person asks the owner, who approves from their To do list. */
function RequestAccess({ id }: { id: string }) {
  const drive = useDrive();
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState('');
  const send = useMutation({
    mutationFn: async () => {
      const cfg = await (await fetch('/config.json')).json();
      return drive.post('/api/access-requests', {
        urn: `urn:tunako:${cfg.org}:drive:file:${id}`,
        message: message || undefined,
      });
    },
    onSuccess: () => setSent(true),
  });
  if (sent) return <p role="status">Demande envoyée. Le propriétaire la verra dans sa liste « À faire ».</p>;
  return (
    <div>
      <label htmlFor="ar-msg">Message pour le propriétaire (facultatif)</label>
      <input id="ar-msg" className="tk-input" value={message} onChange={(e) => setMessage(e.target.value)} />
      <button type="button" className="tk-btn tk-btn--primary" onClick={() => send.mutate()}>
        Demander l'accès
      </button>
    </div>
  );
}
