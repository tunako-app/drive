import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useDirectory } from '@tunako/react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useDrive } from './api';
import { date } from './format';
import type { Link, Share } from './types';

const ROLES = {
  reader: 'Lecteur',
  commenter: 'Commentateur',
  editor: 'Éditeur',
  owner: 'Propriétaire',
} as const;

/**
 * The Share window: people, teams and groups (OpenFGA shares, inherited ones listed read-only), and the
 * external link with its expiry, password and download switch.
 */
export function ShareDialog({
  kind,
  id,
  name,
  urn,
  onClose,
}: {
  kind: 'file' | 'folder';
  id: string;
  name: string;
  urn: string;
  onClose: () => void;
}) {
  const drive = useDrive();
  const qc = useQueryClient();
  const { people, nameOf } = useDirectory();
  const base = `/api/${kind === 'file' ? 'files' : 'folders'}/${id}`;
  const ref = useRef<HTMLDivElement>(null);
  const [who, setWho] = useState('');
  const [role, setRole] = useState<'reader' | 'commenter' | 'editor'>('reader');
  const [days, setDays] = useState('30');
  const [password, setPassword] = useState('');
  const [allowDownload, setAllowDownload] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const shares = useQuery({
    queryKey: ['drive', 'shares', id],
    queryFn: () => drive.get<Share[]>(`${base}/shares`),
  });
  const links = useQuery({
    queryKey: ['drive', 'links', id],
    queryFn: () => drive.get<Link[]>(`${base}/links`),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['drive'] });
  const fail = (e: unknown) =>
    setError((e as { body?: { message?: string } }).body?.message ?? 'Action refusée');

  const invite = useMutation({
    mutationFn: () => {
      const person = people.find((p) => p.name === who || p.id === who);
      // A name from the directory is a person; anything else is the id of a team (an ID group).
      return drive.post(
        `${base}/shares`,
        person ? { userId: person.id, role } : { teamId: who.trim(), role },
      );
    },
    onSuccess: () => {
      setWho('');
      setError(null);
      return refresh();
    },
    onError: fail,
  });
  const change = useMutation({
    mutationFn: (s: { share: Share; role: 'reader' | 'commenter' | 'editor' }) =>
      drive.post(
        `${base}/shares`,
        s.share.kind === 'user' ? { userId: s.share.id, role: s.role } : { teamId: s.share.id, role: s.role },
      ),
    onSuccess: refresh,
    onError: fail,
  });
  const unshare = useMutation({
    mutationFn: (s: Share) =>
      drive.del(`${base}/shares?${s.kind === 'user' ? 'userId' : 'teamId'}=${encodeURIComponent(s.id)}`),
    onSuccess: refresh,
    onError: fail,
  });
  const makeLink = useMutation({
    mutationFn: () =>
      drive.post(`${base}/links`, {
        expiresAt: new Date(Date.now() + Number(days) * 86_400_000).toISOString(),
        password: password || undefined,
        allowDownload,
      }),
    onSuccess: () => {
      setPassword('');
      setError(null);
      return refresh();
    },
    onError: fail,
  });
  const revoke = useMutation({
    mutationFn: (l: Link) => drive.del(`/api/links/${l.id}`),
    onSuccess: refresh,
    onError: fail,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (who.trim()) invite.mutate();
  };
  const direct = (shares.data ?? []).filter((s) => !s.inheritedFromUrn);
  const inherited = (shares.data ?? []).filter((s) => s.inheritedFromUrn);
  const live = (links.data ?? []).filter((l) => l.status === 'active' || l.status === 'pending-approval');

  return (
    <div className="drv-modal" role="presentation">
      <div
        className="drv-modal__box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-title"
        tabIndex={-1}
        ref={ref}
      >
        <h2 id="share-title">Partager « {name} »</h2>
        <p className="tk-muted">{urn}</p>
        <form className="drv-invite" onSubmit={submit}>
          <label htmlFor="share-who">Ajouter des personnes, des équipes ou des groupes</label>
          <input
            id="share-who"
            className="tk-input"
            list="share-people"
            placeholder="Nom d'une personne, ou identifiant d'une équipe"
            value={who}
            onChange={(e) => setWho(e.target.value)}
          />
          <datalist id="share-people">
            {people.map((p) => (
              <option key={p.id} value={p.name} />
            ))}
          </datalist>
          <label htmlFor="share-role">Rôle</label>
          <select
            id="share-role"
            className="tk-input"
            value={role}
            onChange={(e) => setRole(e.target.value as 'reader' | 'commenter' | 'editor')}
          >
            <option value="reader">Lecteur</option>
            <option value="commenter">Commentateur</option>
            <option value="editor">Éditeur</option>
          </select>
          <button type="submit" className="tk-btn tk-btn--primary">
            Inviter
          </button>
        </form>
        {error && (
          <p className="tk-error" role="alert">
            {error}
          </p>
        )}

        {inherited.length > 0 && (
          <section aria-label="Accès hérités">
            <h3>Accès hérités du dossier</h3>
            <p className="tk-muted">
              Ces accès s'appliquent à tout ce que contient le dossier d'origine. Pour les changer, modifiez
              le dossier d'origine.
            </p>
            <ul className="tk-list">
              {inherited.map((s) => (
                <li key={`${s.kind}${s.id}${s.inheritedFromUrn}`} className="drv-share">
                  <span>{s.kind === 'team' ? `Équipe ${s.id}` : nameOf(s.id)}</span>
                  <span className="tk-badge">{ROLES[s.role]}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section aria-label="Accès ajoutés sur ce fichier seulement">
          <h3>Accès directs</h3>
          <ul className="tk-list" data-testid="shares">
            {direct.map((s) => (
              <li key={`${s.kind}${s.id}`} className="drv-share">
                <span>{s.kind === 'team' ? `Équipe ${s.id}` : nameOf(s.id)}</span>
                {s.role === 'owner' ? (
                  <span className="tk-badge">Propriétaire</span>
                ) : (
                  <>
                    <select
                      className="tk-input"
                      aria-label={`Rôle de ${nameOf(s.id)}`}
                      value={s.role}
                      onChange={(e) =>
                        change.mutate({ share: s, role: e.target.value as 'reader' | 'commenter' | 'editor' })
                      }
                    >
                      <option value="reader">Lecteur</option>
                      <option value="commenter">Commentateur</option>
                      <option value="editor">Éditeur</option>
                    </select>
                    <button
                      type="button"
                      className="tk-btn tk-btn--ghost tk-btn--small"
                      onClick={() => unshare.mutate(s)}
                    >
                      Retirer l'accès
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>

        <section aria-label="Lien pour une personne extérieure">
          <h3>Lien pour une personne extérieure</h3>
          <ul className="tk-list">
            {live.map((l) => (
              <li key={l.id} className="drv-link">
                <input
                  className="tk-input"
                  readOnly
                  aria-label="Adresse du lien"
                  value={l.url}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <span className="tk-muted">
                  {l.status === 'pending-approval'
                    ? "En attente d'accord"
                    : `Expire le ${l.expiresAt ? date(l.expiresAt) : 'jamais'}`}
                  {l.passwordProtected ? ' · mot de passe' : ''} · {l.openCount} ouverture(s)
                </span>
                <button
                  type="button"
                  className="tk-btn tk-btn--small"
                  onClick={() => void navigator.clipboard?.writeText(l.url)}
                >
                  Copier le lien
                </button>
                <button
                  type="button"
                  className="tk-btn tk-btn--ghost tk-btn--small"
                  onClick={() => revoke.mutate(l)}
                >
                  Révoquer
                </button>
              </li>
            ))}
          </ul>
          <div className="drv-newlink">
            <label>
              Expire dans
              <select className="tk-input" value={days} onChange={(e) => setDays(e.target.value)}>
                <option value="7">7 jours</option>
                <option value="30">30 jours</option>
                <option value="90">90 jours (maximum)</option>
              </select>
            </label>
            <label>
              Mot de passe
              <input
                className="tk-input"
                type="password"
                autoComplete="new-password"
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <label className="drv-check">
              <input
                type="checkbox"
                checked={allowDownload}
                onChange={(e) => setAllowDownload(e.target.checked)}
              />{' '}
              Autoriser le téléchargement
            </label>
            <button type="button" className="tk-btn" onClick={() => makeLink.mutate()}>
              Créer un lien
            </button>
          </div>
          <p className="tk-muted">
            Une expiration est obligatoire pour un lien externe (réglage de l'administrateur). Chaque
            ouverture est consignée dans l'activité du fichier.
          </p>
        </section>
        <footer className="drv-modal__foot">
          <button type="button" className="tk-btn tk-btn--primary" onClick={onClose}>
            Terminé
          </button>
        </footer>
      </div>
    </div>
  );
}
