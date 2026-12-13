import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, AppMark, useDirectory } from '@tunako/react';
import { type DragEvent, type FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useDrive } from './api';
import { bytes, date, kindOf } from './format';
import { ShareDialog } from './share';
import type { DriveFile, Folder, FolderNode, Item } from './types';
import { useUploads } from './uploads';

type Row = { kind: 'file'; file: DriveFile } | { kind: 'folder'; folder: Folder };
const rowId = (r: Row) => (r.kind === 'file' ? r.file.id : r.folder.id);
const rowName = (r: Row) => (r.kind === 'file' ? r.file.name : r.folder.name);

/** Path of folder names from a space down to `id`, from the nested tree. */
function crumbs(tree: FolderNode[], id: string): Folder[] {
  for (const n of tree) {
    if (n.folder.id === id) return [n.folder];
    const below = crumbs(n.children, id);
    if (below.length) return [n.folder, ...below];
  }
  return [];
}

function flat(tree: FolderNode[], depth = 0): Array<{ folder: Folder; depth: number }> {
  return tree.flatMap((n) => [{ folder: n.folder, depth }, ...flat(n.children, depth + 1)]);
}

/** The list of files and folders of a folder, with selection, actions and a drop zone. Also used by the other lists. */
export function ItemList({
  rows,
  empty,
  onOpenFolder,
}: {
  rows: Row[];
  empty: string;
  onOpenFolder?: (id: string) => void;
}) {
  const drive = useDrive();
  const { nameOf } = useDirectory();
  const qc = useQueryClient();
  const tree = useQuery({
    queryKey: ['drive', 'tree'],
    queryFn: () => drive.get<FolderNode[]>('/api/folders/tree'),
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sharing, setSharing] = useState<Row | null>(null);
  const [moving, setMoving] = useState(false);
  const [type, setType] = useState('all');
  const [sort, setSort] = useState<'recent' | 'name' | 'size'>('recent');
  const [view, setView] = useState<'list' | 'grid'>('list');

  const visible = rows
    .filter((r) => r.kind === 'folder' || type === 'all' || kindOf(r.file.mimeType, r.file.name) === type)
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
      if (sort === 'name') return rowName(a).localeCompare(rowName(b));
      if (sort === 'size' && a.kind === 'file' && b.kind === 'file') return b.file.size - a.file.size;
      return 0;
    });
  const chosen = visible.filter((r) => selected.has(rowId(r)));
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const refresh = () => qc.invalidateQueries({ queryKey: ['drive'] });

  const remove = useMutation({
    mutationFn: async () => {
      for (const r of chosen) {
        if (r.kind === 'folder') {
          await drive.del(`/api/folders/${r.folder.id}`);
          continue;
        }
        try {
          await drive.del(`/api/files/${r.file.id}`);
        } catch (err) {
          // A signed document is not deleted by mistake: the server asks, the person confirms (C-118).
          if (!(err instanceof ApiError) || err.status !== 409) throw err;
          if (!confirm(`« ${r.file.name} » a une preuve de signature. Le supprimer quand même ?`)) continue;
          await drive.del(`/api/files/${r.file.id}?confirmLocked=true`);
        }
      }
    },
    onSuccess: () => {
      setSelected(new Set());
      return refresh();
    },
  });
  const move = useMutation({
    mutationFn: async (folderId: string) => {
      for (const r of chosen) {
        if (r.kind === 'file') await drive.post(`/api/files/${r.file.id}/move`, { folderId });
        else await drive.patch(`/api/folders/${r.folder.id}`, { parentId: folderId });
      }
    },
    onSuccess: () => {
      setMoving(false);
      setSelected(new Set());
      return refresh();
    },
  });
  const favorite = useMutation({
    mutationFn: (r: Row) =>
      r.kind === 'file'
        ? r.file.favorite
          ? drive.del(`/api/favorites/${r.file.id}`)
          : drive.put(`/api/favorites/${r.file.id}`)
        : r.folder.favorite
          ? drive.del(`/api/favorites/${r.folder.id}`)
          : drive.put(`/api/favorites/${r.folder.id}`),
    onSuccess: refresh,
  });
  const download = () => {
    for (const r of chosen) {
      if (r.kind === 'file') void drive.save(`/api/files/${r.file.id}/download`, r.file.name);
      else void drive.save(`/api/folders/${r.folder.id}/download`, `${r.folder.name}.zip`);
    }
  };

  return (
    <>
      <fieldset className="drv-filters" aria-label="Filtrer ce dossier">
        <label>
          Type
          <select className="tk-input" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="all">Tous les types</option>
            {['PDF', 'Image', 'Tableur', 'Présentation', 'Document', 'Texte', 'Vidéo'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label>
          Trier par
          <select className="tk-input" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
            <option value="recent">Modifié (récent)</option>
            <option value="name">Nom</option>
            <option value="size">Taille</option>
          </select>
        </label>
        <div className="drv-views">
          <button
            type="button"
            className="tk-btn tk-btn--small"
            aria-pressed={view === 'list'}
            onClick={() => setView('list')}
          >
            Liste
          </button>
          <button
            type="button"
            className="tk-btn tk-btn--small"
            aria-pressed={view === 'grid'}
            onClick={() => setView('grid')}
          >
            Vignettes
          </button>
        </div>
      </fieldset>

      {chosen.length > 0 && (
        <div className="drv-selbar" role="toolbar" aria-label="Actions sur la sélection">
          <strong>{chosen.length} élément(s) sélectionné(s)</strong>
          <button
            type="button"
            className="tk-btn tk-btn--small"
            onClick={() => setSharing(chosen[0])}
            disabled={chosen.length !== 1}
          >
            Partager
          </button>
          <button type="button" className="tk-btn tk-btn--small" onClick={download}>
            Télécharger
          </button>
          <button type="button" className="tk-btn tk-btn--small" onClick={() => setMoving(true)}>
            Déplacer
          </button>
          <button type="button" className="tk-btn tk-btn--small" onClick={() => remove.mutate()}>
            Supprimer
          </button>
        </div>
      )}
      {moving && (
        <div className="drv-picker" role="dialog" aria-label="Déplacer vers">
          <strong>Déplacer vers</strong>
          <ul className="tk-list">
            {flat(tree.data ?? []).map(({ folder, depth }) => (
              <li key={folder.id} style={{ paddingInlineStart: depth * 14 }}>
                <button
                  type="button"
                  className="tk-btn tk-btn--ghost tk-btn--small"
                  onClick={() => move.mutate(folder.id)}
                >
                  {folder.name}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="tk-btn tk-btn--small" onClick={() => setMoving(false)}>
            Annuler
          </button>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="drv-empty">
          <AppMark app="drive" variant="icon" size={48} />
          <p className="tk-muted">{empty}</p>
        </div>
      ) : (
        <table className={`drv-table${view === 'grid' ? ' drv-table--grid' : ''}`} data-testid="items">
          <thead>
            <tr>
              <th scope="col">
                <span className="tk-sr-only">Sélection</span>
              </th>
              <th scope="col">Nom</th>
              <th scope="col">Type</th>
              <th scope="col">Propriétaire</th>
              <th scope="col">Modifié</th>
              <th scope="col">Taille</th>
              <th scope="col">
                <span className="tk-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr key={rowId(r)} aria-selected={selected.has(rowId(r))}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Sélectionner ${rowName(r)}`}
                    checked={selected.has(rowId(r))}
                    onChange={() => toggle(rowId(r))}
                  />
                </td>
                <td className="drv-name">
                  {r.kind === 'folder' ? (
                    <Link to={`/f/${r.folder.id}`} onClick={() => onOpenFolder?.(r.folder.id)}>
                      {r.folder.name}
                    </Link>
                  ) : (
                    <Link to={`/file/${r.file.id}`}>{r.file.name}</Link>
                  )}
                  {r.kind === 'file' && r.file.scanStatus === 'infected' && (
                    <span className="tk-badge drv-bad">En quarantaine</span>
                  )}
                  {r.kind === 'file' && r.file.ocrStatus === 'done' && (
                    <span className="tk-badge">Texte reconnu</span>
                  )}
                  {r.kind === 'file' &&
                    r.file.tags.map((t) => (
                      <span key={t} className="tk-badge drv-tag">
                        {t}
                      </span>
                    ))}
                </td>
                <td>{r.kind === 'folder' ? 'Dossier' : kindOf(r.file.mimeType, r.file.name)}</td>
                <td>
                  {r.kind === 'folder'
                    ? r.folder.ownerId
                      ? nameOf(r.folder.ownerId)
                      : 'Équipe'
                    : nameOf(r.file.ownerId)}
                </td>
                <td>{r.kind === 'file' ? date(r.file.updatedAt) : ''}</td>
                <td>{r.kind === 'file' ? bytes(r.file.size) : ''}</td>
                <td className="drv-actions">
                  <button
                    type="button"
                    className="tk-btn tk-btn--ghost tk-btn--small"
                    aria-pressed={r.kind === 'file' ? r.file.favorite : r.folder.favorite}
                    onClick={() => favorite.mutate(r)}
                  >
                    {(r.kind === 'file' ? r.file.favorite : r.folder.favorite)
                      ? 'Retirer des favoris'
                      : 'Favori'}
                  </button>
                  <button
                    type="button"
                    className="tk-btn tk-btn--ghost tk-btn--small"
                    onClick={() => setSharing(r)}
                  >
                    Partager
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {sharing && (
        <ShareDialog
          kind={sharing.kind}
          id={rowId(sharing)}
          name={rowName(sharing)}
          urn={sharing.kind === 'file' ? sharing.file.urn : sharing.folder.urn}
          onClose={() => setSharing(null)}
        />
      )}
    </>
  );
}

/** A folder: breadcrumb, actions, drop zone, list. `/` redirects to the person's personal space. */
export function Browser() {
  const { id } = useParams();
  const drive = useDrive();
  const qc = useQueryClient();
  const { upload } = useUploads();
  const fileInput = useRef<HTMLInputElement>(null);
  const dirInput = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [params, setParams] = useSearchParams();

  const spaces = useQuery({
    queryKey: ['drive', 'spaces'],
    queryFn: () => drive.get<Folder[]>('/api/spaces'),
  });
  const folderId = id ?? spaces.data?.[0]?.id;

  // The "Nouveau" menu of the Tunako bar asks for an action through `?new=`.
  const wanted = params.get('new');
  useEffect(() => {
    if (!wanted || !folderId) return;
    if (wanted === 'folder') setNaming(true);
    if (wanted === 'upload') fileInput.current?.click();
    setParams({}, { replace: true });
  }, [wanted, folderId, setParams]);
  const tree = useQuery({
    queryKey: ['drive', 'tree'],
    queryFn: () => drive.get<FolderNode[]>('/api/folders/tree'),
  });
  const folder = useQuery({
    queryKey: ['drive', 'folder', folderId],
    enabled: !!folderId,
    queryFn: () => drive.get<Folder>(`/api/folders/${folderId}`),
  });
  const kids = useQuery({
    queryKey: ['drive', 'folders', folderId],
    enabled: !!folderId,
    queryFn: () => drive.get<Folder[]>(`/api/folders?parentId=${folderId}`),
  });
  const files = useQuery({
    queryKey: ['drive', 'files', folderId],
    enabled: !!folderId,
    queryFn: () => drive.get<DriveFile[]>(`/api/files?folderId=${folderId}`),
  });

  const create = useMutation({
    mutationFn: () => drive.post<Folder>('/api/folders', { name, parentId: folderId }),
    onSuccess: () => {
      setNaming(false);
      setName('');
      return qc.invalidateQueries({ queryKey: ['drive'] });
    },
  });
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (folderId) upload([...e.dataTransfer.files], folderId);
  };
  const submitName = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) create.mutate();
  };

  if (!folderId) return <p className="tk-muted">Chargement…</p>;
  const path = crumbs(tree.data ?? [], folderId);
  const rows: Row[] = [
    ...(kids.data ?? []).map((f) => ({ kind: 'folder' as const, folder: f })),
    ...(files.data ?? []).map((f) => ({ kind: 'file' as const, file: f })),
  ];
  return (
    <section
      aria-labelledby="folder-title"
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <nav aria-label="Fil d'Ariane" className="drv-crumbs">
        {path.map((f, i) => (
          <span key={f.id}>
            {i > 0 && ' / '}
            <Link to={`/f/${f.id}`}>{f.name}</Link>
          </span>
        ))}
      </nav>
      <div className="drv-head">
        <div>
          <h1 id="folder-title">{folder.data?.name ?? '…'}</h1>
          <p className="tk-muted">
            {rows.length} élément(s){folder.data?.archived ? ' · dossier archivé, lecture seule' : ''}
          </p>
        </div>
        <div className="drv-head__actions">
          <button type="button" className="tk-btn" onClick={() => setNaming(true)}>
            Nouveau dossier
          </button>
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => fileInput.current?.click()}>
            Téléverser
          </button>
        </div>
      </div>
      {naming && (
        <form className="drv-newfolder" onSubmit={submitName}>
          <label htmlFor="newfolder" className="tk-sr-only">
            Nom du dossier
          </label>
          <input
            id="newfolder"
            className="tk-input"
            placeholder="Nom du dossier"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className="tk-btn tk-btn--primary">
            Créer
          </button>
          <button type="button" className="tk-btn" onClick={() => setNaming(false)}>
            Annuler
          </button>
        </form>
      )}
      <div className={`drv-drop${over ? ' drv-drop--over' : ''}`} data-testid="dropzone">
        <p>
          <strong>Déposez des fichiers ou un dossier entier ici</strong>
        </p>
        <p className="tk-muted">
          Jusqu'à 500 Go par fichier. Un envoi interrompu reprend où il s'est arrêté. Les fichiers reçoivent
          les droits du dossier {folder.data?.name}.
        </p>
        <button type="button" className="tk-btn tk-btn--small" onClick={() => fileInput.current?.click()}>
          Choisir des fichiers
        </button>{' '}
        <button type="button" className="tk-btn tk-btn--small" onClick={() => dirInput.current?.click()}>
          Choisir un dossier
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          aria-label="Fichiers à téléverser"
          onChange={(e) => {
            upload([...(e.target.files ?? [])], folderId);
            e.target.value = '';
          }}
        />
        <input
          ref={dirInput}
          type="file"
          hidden
          aria-label="Dossier à téléverser"
          {...({ webkitdirectory: '' } as object)}
          onChange={(e) => {
            upload([...(e.target.files ?? [])], folderId);
            e.target.value = '';
          }}
        />
      </div>
      <ItemList rows={rows} empty="Ce dossier est vide." />
    </section>
  );
}

export const itemsToRows = (items: Item[]): Row[] =>
  items.flatMap((i): Row[] =>
    i.kind === 'file' && i.file
      ? [{ kind: 'file', file: i.file }]
      : i.folder
        ? [{ kind: 'folder', folder: i.folder }]
        : [],
  );
