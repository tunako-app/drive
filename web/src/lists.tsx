import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { parseUrn, useDirectory } from '@tunako/react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router';
import { useDrive } from './api';
import { ItemList, itemsToRows } from './browser';
import { bytes, dateTime, kindOf } from './format';
import { useIsAdmin } from './shell';
import type { DriveFile, Hit, Item, TrashItem } from './types';

const fold = (s: string) =>
  Array.from(s, (c) => c.normalize('NFD')[0])
    .join('')
    .toLowerCase();

function Page({ title, children, note }: { title: string; children: React.ReactNode; note?: string }) {
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">{title}</h1>
      {note && <p className="tk-muted">{note}</p>}
      {children}
    </section>
  );
}

export function SharedWithMe() {
  const drive = useDrive();
  const { data } = useQuery({
    queryKey: ['drive', 'shared'],
    queryFn: () => drive.get<Item[]>('/api/shared-with-me'),
  });
  return (
    <Page
      title="Partagés avec moi"
      note="Ce que d'autres personnes ou équipes vous ont partagé, en dehors de vos espaces."
    >
      <ItemList rows={itemsToRows(data ?? [])} empty="Rien ne vous a été partagé pour l'instant." />
    </Page>
  );
}

export function Favorites() {
  const drive = useDrive();
  const { data } = useQuery({
    queryKey: ['drive', 'favorites'],
    queryFn: () => drive.get<Item[]>('/api/favorites'),
  });
  return (
    <Page title="Favoris">
      <ItemList
        rows={itemsToRows(data ?? [])}
        empty="Épinglez un fichier ou un dossier pour le retrouver ici."
      />
    </Page>
  );
}

export function Recents() {
  const drive = useDrive();
  const { data } = useQuery({
    queryKey: ['drive', 'recents'],
    queryFn: () => drive.get<DriveFile[]>('/api/recents'),
  });
  return (
    <Page title="Récents" note="Les fichiers que vous avez ouverts, modifiés ou envoyés récemment.">
      <ItemList
        rows={(data ?? []).map((file) => ({ kind: 'file' as const, file }))}
        empty="Aucun fichier récent."
      />
    </Page>
  );
}

/** The trash: mine, or everybody's for an admin. Restore and delete for good. */
export function Trash() {
  const drive = useDrive();
  const qc = useQueryClient();
  const admin = useIsAdmin();
  const { nameOf } = useDirectory();
  const scope = admin ? 'all' : 'mine';
  const { data } = useQuery({
    queryKey: ['drive', 'trash', scope],
    queryFn: () => drive.get<TrashItem[]>(`/api/trash?scope=${scope}`),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['drive'] });
  const restore = useMutation({
    mutationFn: (t: TrashItem) =>
      drive.post(`/api/${t.kind === 'file' ? 'files' : 'folders'}/${t.id}/restore`),
    onSuccess: refresh,
  });
  const purge = useMutation({
    mutationFn: (t: TrashItem) => drive.del(`/api/trash/${t.id}`),
    onSuccess: refresh,
  });
  const empty = useMutation({ mutationFn: () => drive.del('/api/trash'), onSuccess: refresh });
  const days = (iso: string) => Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000));
  return (
    <Page
      title="Corbeille"
      note="Les éléments supprimés restent 30 jours (réglage de l'administrateur), puis disparaissent pour de bon. Un fichier supprimé laisse une trace : les cartes dans Chat, Tasks et Mail qui le citent passent à « fichier supprimé », avec un lien de restauration."
    >
      {(data ?? []).length === 0 ? (
        <p className="tk-muted drv-empty">La corbeille est vide.</p>
      ) : (
        <table className="drv-table" data-testid="trash">
          <thead>
            <tr>
              <th scope="col">Nom</th>
              <th scope="col">Supprimé par</th>
              <th scope="col">Supprimé le</th>
              <th scope="col">Suppression définitive</th>
              <th scope="col">
                <span className="tk-sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(data ?? []).map((t) => (
              <tr key={t.id}>
                <td>
                  {t.name}
                  {t.kind === 'folder' && ' (dossier)'}
                </td>
                <td>{nameOf(t.trashedBy ?? t.ownerId)}</td>
                <td>{dateTime(t.trashedAt)}</td>
                <td>{days(t.purgeAt)} jours</td>
                <td className="drv-actions">
                  <button type="button" className="tk-btn tk-btn--small" onClick={() => restore.mutate(t)}>
                    Restaurer
                  </button>
                  <button
                    type="button"
                    className="tk-btn tk-btn--ghost tk-btn--small"
                    onClick={() => purge.mutate(t)}
                  >
                    Supprimer pour de bon
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {(data ?? []).length > 0 && (
        <p>
          <button type="button" className="tk-btn" onClick={() => empty.mutate()}>
            Vider la corbeille
          </button>{' '}
          <span className="tk-muted">Seul le propriétaire ou un administrateur peut restaurer.</span>
        </p>
      )}
    </Page>
  );
}

/** Search with the text OCR read from scans: each hit says where it matched. */
export function Search() {
  const [params] = useSearchParams();
  const q = params.get('q') ?? '';
  const drive = useDrive();
  const { nameOf } = useDirectory();
  const { data, isPending } = useQuery({
    queryKey: ['drive', 'search', q],
    enabled: q.length > 0,
    queryFn: () => drive.get<Hit[]>(`/api/search?q=${encodeURIComponent(q)}&limit=50`),
  });
  const ocr = (data ?? []).filter((h) => h.matches.some((m) => m.in === 'ocr')).length;
  const mark = (text: string) => {
    const at = fold(text).indexOf(fold(q));
    if (at < 0) return text;
    return (
      <>
        {text.slice(0, at)}
        <mark>{text.slice(at, at + q.length)}</mark>
        {text.slice(at + q.length)}
      </>
    );
  };
  return (
    <Page
      title="Recherche dans Drive"
      note="La recherche respecte vos droits : un fichier auquel vous n'avez pas accès n'apparaît pas, même si son texte correspond."
    >
      {isPending ? (
        <p className="tk-muted">Recherche…</p>
      ) : (
        <>
          <p role="status">
            {data?.length ?? 0} résultat(s) pour « {q} », dont {ocr} trouvé(s) dans du texte numérisé
          </p>
          <ul className="tk-list" data-testid="hits">
            {(data ?? []).map((h) => (
              <li key={h.file.id} className="drv-hit">
                <Link to={`/file/${h.file.id}`}>{h.file.name}</Link>{' '}
                {h.matches.some((m) => m.in === 'ocr') && <span className="tk-badge">Texte reconnu</span>}
                {h.matches.some((m) => m.in === 'content') && (
                  <span className="tk-badge">Texte du fichier</span>
                )}
                <div className="tk-muted">
                  {kindOf(h.file.mimeType, h.file.name)} · {nameOf(h.file.ownerId)} · {bytes(h.file.size)}
                </div>
                {h.matches
                  .filter((m) => m.in !== 'name')
                  .map((m) => (
                    <p key={m.in} className="drv-snippet">
                      {mark(m.snippet)}
                    </p>
                  ))}
              </li>
            ))}
          </ul>
          <p className="tk-muted">
            Texte reconnu par Tesseract au dépôt. La reconnaissance peut se tromper sur un scan de mauvaise
            qualité : le texte est une aide à la recherche, le scan reste la référence.
          </p>
        </>
      )}
    </Page>
  );
}

/** `/r/<urn>`: where a card in another app lands. */
export function Resolve() {
  const { '*': rest } = useParams();
  const urn = decodeURIComponent(rest ?? '');
  const p = parseUrn(urn);
  if (p?.app === 'drive' && p.type === 'folder') return <Navigate to={`/f/${p.id}`} replace />;
  if (p?.app === 'drive' && p.type === 'file') return <Navigate to={`/file/${p.id}`} replace />;
  return (
    <Page title="Introuvable">
      <p className="tk-muted">Cette adresse ne désigne ni un fichier ni un dossier de Drive.</p>
    </Page>
  );
}
