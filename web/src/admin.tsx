import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useDirectory } from '@tunako/react';
import { type FormEvent, useEffect, useState } from 'react';
import { Navigate } from 'react-router';
import { useDrive } from './api';
import { bytes, dateTime } from './format';
import { useAdmin } from './shell';
import type { DriveFile, Link, Settings, Usage } from './types';

const GB = 1024 ** 3;

function Usages() {
  const drive = useDrive();
  const { nameOf } = useDirectory();
  const { data } = useQuery({
    queryKey: ['drive', 'usage', 'all'],
    queryFn: () => drive.get<Usage>('/api/usage?scope=all'),
  });
  const total = (data?.users ?? []).reduce((n, u) => n + u.usedBytes, 0);
  return (
    <section aria-labelledby="usage-title">
      <h2 id="usage-title">Espace utilisé</h2>
      <p>
        <strong>{bytes(total)}</strong> pour l'entreprise · Aucun quota imposé par défaut
      </p>
      <h3>Équipes</h3>
      <ul className="tk-list">
        {(data?.teams ?? []).map((t) => (
          <li key={t.id}>
            {t.id} : {bytes(t.usedBytes)}
          </li>
        ))}
      </ul>
      <h3>Personnes, les plus lourdes d'abord</h3>
      <ul className="tk-list">
        {(data?.users ?? []).map((u) => (
          <li key={u.id}>
            {nameOf(u.id)} : {bytes(u.usedBytes)}
            {u.quotaBytes ? ` sur ${bytes(u.quotaBytes)}` : ''}
          </li>
        ))}
      </ul>
    </section>
  );
}

function SettingsForm() {
  const drive = useDrive();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['drive', 'settings'],
    queryFn: () => drive.get<Settings>('/api/settings'),
  });
  const [s, setS] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (data) setS(data);
  }, [data]);
  const save = useMutation({
    mutationFn: (v: Settings) => drive.put<Settings>('/api/settings', v),
    onSuccess: () => {
      setSaved(true);
      return qc.invalidateQueries({ queryKey: ['drive', 'settings'] });
    },
  });
  if (!s) return null;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
    setSaved(false);
    setS({ ...s, [k]: v });
  };
  const num = (v: string) => (v === '' ? null : Number(v));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(s);
  };
  return (
    <form onSubmit={submit} aria-labelledby="settings-title" className="drv-settings">
      <h2 id="settings-title">Fichiers, versions et corbeille</h2>
      <p className="tk-muted">Valeurs par défaut de l'entreprise, modifiables à tout moment.</p>
      <label>
        Taille maximale par fichier (Go)
        <input
          className="tk-input"
          type="number"
          min={1}
          value={Math.round(s.maxFileSizeBytes / GB)}
          onChange={(e) => set('maxFileSizeBytes', Number(e.target.value) * GB)}
        />
      </label>
      <label>
        Versions conservées par fichier
        <input
          className="tk-input"
          type="number"
          min={1}
          value={s.versionsMax}
          onChange={(e) => set('versionsMax', Number(e.target.value))}
        />
      </label>
      <label>
        Durée de conservation des versions (jours)
        <input
          className="tk-input"
          type="number"
          min={1}
          value={s.versionsKeepDays}
          onChange={(e) => set('versionsKeepDays', Number(e.target.value))}
        />
      </label>
      <label>
        Durée de la corbeille (jours)
        <input
          className="tk-input"
          type="number"
          min={1}
          value={s.trashKeepDays}
          onChange={(e) => set('trashKeepDays', Number(e.target.value))}
        />
      </label>
      <label>
        Extensions interdites (séparées par des virgules)
        <input
          className="tk-input"
          value={s.forbiddenExtensions.join(', ')}
          onChange={(e) =>
            set(
              'forbiddenExtensions',
              e.target.value
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean),
            )
          }
        />
      </label>
      <h2>Quota facultatif</h2>
      <p className="tk-muted">
        Aucun quota n'est imposé en auto-hébergement. Vous pouvez en fixer un si vous le souhaitez.
      </p>
      <label>
        Quota par personne (Go, vide = aucun)
        <input
          className="tk-input"
          type="number"
          min={1}
          value={s.quotaPerUserBytes === null ? '' : Math.round(s.quotaPerUserBytes / GB)}
          onChange={(e) =>
            set(
              'quotaPerUserBytes',
              num(e.target.value) === null ? null : (num(e.target.value) as number) * GB,
            )
          }
        />
      </label>
      <label>
        Quota par équipe (Go, vide = aucun)
        <input
          className="tk-input"
          type="number"
          min={1}
          value={s.quotaPerTeamBytes === null ? '' : Math.round(s.quotaPerTeamBytes / GB)}
          onChange={(e) =>
            set(
              'quotaPerTeamBytes',
              num(e.target.value) === null ? null : (num(e.target.value) as number) * GB,
            )
          }
        />
      </label>
      <label>
        Alerte au seuil de (%)
        <input
          className="tk-input"
          type="number"
          min={1}
          max={100}
          value={s.quotaAlertPercent}
          onChange={(e) => set('quotaAlertPercent', Number(e.target.value))}
        />
      </label>
      <h2>Partage externe et sécurité</h2>
      <label>
        Partage avec l'extérieur
        <select
          className="tk-input"
          value={s.externalSharing}
          onChange={(e) => set('externalSharing', e.target.value as Settings['externalSharing'])}
        >
          <option value="allowed">Libre</option>
          <option value="approval">Soumis à accord</option>
          <option value="forbidden">Interdit</option>
        </select>
      </label>
      <label>
        Expiration maximale d'un lien (jours, vide = aucune)
        <input
          className="tk-input"
          type="number"
          min={1}
          value={s.externalLinkMaxDays ?? ''}
          onChange={(e) => set('externalLinkMaxDays', num(e.target.value))}
        />
      </label>
      <label className="drv-check">
        <input
          type="checkbox"
          checked={s.antivirusEnabled}
          onChange={(e) => set('antivirusEnabled', e.target.checked)}
        />{' '}
        Analyse antivirus au dépôt (sans ClamAV configuré, les fichiers sont marqués « non analysés »)
      </label>
      <p className="tk-muted">
        Chiffrement au repos côté serveur, une clé par organisation. Pas de chiffrement de bout en bout :
        Drive doit lire le contenu pour l'aperçu, la reconnaissance de texte et la recherche.
      </p>
      <button type="submit" className="tk-btn tk-btn--primary">
        Enregistrer
      </button>
      {saved && <span role="status"> Réglages enregistrés.</span>}
    </form>
  );
}

function Links() {
  const { nameOf } = useDirectory();
  const drive = useDrive();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['drive', 'links', 'pending'],
    queryFn: () => drive.get<Link[]>('/api/links?status=pending-approval'),
  });
  const act = useMutation({
    mutationFn: (p: { l: Link; what: 'approve' | 'reject' }) => drive.post(`/api/links/${p.l.id}/${p.what}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['drive'] }),
  });
  return (
    <section aria-labelledby="links-title">
      <h2 id="links-title">Liens externes à approuver</h2>
      {(data ?? []).length === 0 ? (
        <p className="tk-muted">Aucun lien ne attend d'accord.</p>
      ) : (
        <ul className="tk-list">
          {(data ?? []).map((l) => (
            <li key={l.id} className="drv-link">
              {l.targetUrn} · créé par {nameOf(l.createdBy)}
              <button
                type="button"
                className="tk-btn tk-btn--small tk-btn--primary"
                onClick={() => act.mutate({ l, what: 'approve' })}
              >
                Approuver
              </button>
              <button
                type="button"
                className="tk-btn tk-btn--small"
                onClick={() => act.mutate({ l, what: 'reject' })}
              >
                Refuser
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Quarantine() {
  const { nameOf } = useDirectory();
  const drive = useDrive();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['drive', 'quarantine'],
    queryFn: () => drive.get<DriveFile[]>('/api/quarantine'),
  });
  const release = useMutation({
    mutationFn: (f: DriveFile) => drive.post(`/api/files/${f.id}/release`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['drive'] }),
  });
  const remove = useMutation({
    mutationFn: async (f: DriveFile) => {
      await drive.del(`/api/files/${f.id}`);
      await drive.del(`/api/trash/${f.id}`);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['drive'] }),
  });
  return (
    <section aria-labelledby="quarantine-title">
      <h2 id="quarantine-title">Quarantaine</h2>
      {(data ?? []).length === 0 ? (
        <p className="tk-muted">Aucun fichier en quarantaine.</p>
      ) : (
        <ul className="tk-list">
          {(data ?? []).map((f) => (
            <li key={f.id} className="drv-link">
              {f.name} · {nameOf(f.ownerId)}
              <button type="button" className="tk-btn tk-btn--small" onClick={() => release.mutate(f)}>
                Libérer après vérification
              </button>
              <button type="button" className="tk-btn tk-btn--small" onClick={() => remove.mutate(f)}>
                Supprimer
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Backups() {
  const drive = useDrive();
  const { data } = useQuery({
    queryKey: ['drive', 'backups'],
    queryFn: () =>
      drive.get<Array<{ id: string; at: string; sizeBytes: number; status: string }>>('/api/backups'),
  });
  const [ids, setIds] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const restore = useMutation({
    mutationFn: (backupId: string) =>
      drive.post<{ id: string }>(`/api/backups/${backupId}/restore`, {
        itemIds: ids.split(/[\s,]+/).filter(Boolean),
      }),
    onSuccess: (job) => setMsg(`Restauration lancée (${job.id}).`),
    onError: () => setMsg('Restauration refusée.'),
  });
  return (
    <section aria-labelledby="backup-title">
      <h2 id="backup-title">Sauvegarde et restauration d'urgence</h2>
      <p className="tk-muted">
        Chaque sauvegarde enregistre l'arborescence, les versions et les droits ; les octets sont protégés par
        le versionnement du stockage objet. Une restauration remet les éléments avec leur identifiant, leur
        propriétaire et leurs droits d'origine, sans rien écraser.
      </p>
      <label>
        Identifiants des fichiers ou dossiers à restaurer
        <input className="tk-input" value={ids} onChange={(e) => setIds(e.target.value)} />
      </label>
      <ul className="tk-list">
        {(data ?? []).map((b) => (
          <li key={b.id} className="drv-link">
            {dateTime(b.at)} · {bytes(b.sizeBytes)} · {b.status === 'ok' ? 'réussie' : 'échouée'}
            {b.status === 'ok' && (
              <button
                type="button"
                className="tk-btn tk-btn--small"
                disabled={!ids.trim()}
                onClick={() => restore.mutate(b.id)}
              >
                Restaurer depuis cette sauvegarde
              </button>
            )}
          </li>
        ))}
      </ul>
      {msg && <p role="status">{msg}</p>}
    </section>
  );
}

/** Administration: space, settings, external links to approve, quarantine, backups. Migration is planned (V2). */
export function Admin() {
  const admin = useAdmin();
  const known = useQuery({ queryKey: ['drive', 'is-admin'], queryFn: () => true, enabled: false });
  if (!admin && known.isFetched) return <Navigate to="/" replace />;
  return (
    <section aria-labelledby="admin-title" className="drv-admin">
      <h1 id="admin-title">Administration de Drive</h1>
      <Usages />
      <SettingsForm />
      <Links />
      <Quarantine />
      <Backups />
      <section aria-labelledby="mig-title">
        <h2 id="mig-title">Migration depuis SharePoint</h2>
        <p className="tk-muted">
          Importe l'arborescence, les dates, les propriétaires et les droits. Prévu en V2, pas encore
          disponible. OneDrive et Google Drive : seulement si un client en a besoin.
        </p>
      </section>
    </section>
  );
}
