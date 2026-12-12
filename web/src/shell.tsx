import { useQuery } from '@tanstack/react-query';
import { AppMark, type CreateAction, TunakoBar, useIsAdmin, useUser } from '@tunako/react';
import { type FormEvent, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useDrive } from './api';
import { bytes } from './format';
import type { FolderNode, Usage } from './types';
import { UploadPanel } from './upload-panel';

/** Is the caller an admin? The ID token's role, else the quarantine list: 200 for admins, 403 for the rest. */
export function useAdmin(): boolean {
  const drive = useDrive();
  return useIsAdmin(async () => (await drive.request('/api/quarantine')).ok);
}

/** Where Home and ID serve the pages the bar links to (their own routes, not the kit's defaults). */
const BAR_PATHS = { notifications: '/preferences', profile: '/account/profile' };

const SPACE_LABEL = {
  personal: 'Mon Drive',
  team: 'Équipes',
  company: "Espace de l'entreprise",
  hr: 'Ressources humaines',
} as const;

function Tree({ node, depth = 0 }: { node: FolderNode; depth?: number }) {
  return (
    <li>
      <NavLink
        to={`/f/${node.folder.id}`}
        className="drv-tree__link"
        style={{ paddingInlineStart: 12 + depth * 14 }}
      >
        {node.folder.name}
      </NavLink>
      {node.children.length > 0 && (
        <ul className="drv-tree">
          {node.children.map((c) => (
            <Tree key={c.folder.id} node={c} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Sidebar() {
  const drive = useDrive();
  const tree = useQuery({
    queryKey: ['drive', 'tree'],
    queryFn: () => drive.get<FolderNode[]>('/api/folders/tree'),
  });
  const usage = useQuery({ queryKey: ['drive', 'usage'], queryFn: () => drive.get<Usage>('/api/usage') });
  const roots = tree.data ?? [];
  const groups = (['personal', 'team', 'company', 'hr'] as const).map((kind) => ({
    kind,
    nodes: roots.filter((n) => n.folder.spaceKind === kind),
  }));
  return (
    <nav className="drv-side" aria-label="Dossiers">
      <h2 className="drv-side__title">Dossiers</h2>
      {groups
        .filter((g) => g.nodes.length > 0)
        .map((g) => (
          <section key={g.kind}>
            <h3 className="drv-side__group">{SPACE_LABEL[g.kind]}</h3>
            <ul className="drv-tree">
              {g.nodes.map((n) => (
                <Tree key={n.folder.id} node={n} />
              ))}
            </ul>
          </section>
        ))}
      <NavLink to="/shared" className="drv-tree__link drv-side__shared">
        Partagés avec moi
      </NavLink>
      <div className="drv-quota" data-testid="usage">
        <strong>Espace utilisé</strong>
        <div className="drv-quota__n">{bytes(usage.data?.user?.usedBytes ?? 0)}</div>
        <div className="tk-muted">
          {usage.data?.user?.quotaBytes ? `sur ${bytes(usage.data.user.quotaBytes)}` : 'Aucun quota imposé'}
        </div>
      </div>
    </nav>
  );
}

function AppBar({ admin }: { admin: boolean }) {
  const [q, setQ] = useState('');
  const navigate = useNavigate();
  const search = (e: FormEvent) => {
    e.preventDefault();
    if (q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`);
  };
  return (
    <div className="drv-appbar tk-family-create">
      <strong className="drv-appbar__name">
        <AppMark app="drive" size={22} />
        Drive
      </strong>
      <nav className="drv-appbar__nav" aria-label="Sections de Drive">
        <NavLink to="/" end>
          Fichiers
        </NavLink>
        <NavLink to="/shared">Partagés avec moi</NavLink>
        <NavLink to="/recents">Récents</NavLink>
        <NavLink to="/favorites">Favoris</NavLink>
        <NavLink to="/trash">Corbeille</NavLink>
        {admin && <NavLink to="/admin">Administration</NavLink>}
      </nav>
      {/* biome-ignore lint/a11y/useSemanticElements: a <form role="search"> is the landmark pattern; <search> is not in React's typings */}
      <form className="drv-appbar__search" role="search" onSubmit={search}>
        <label htmlFor="drv-q" className="tk-sr-only">
          Rechercher dans Drive
        </label>
        <input
          id="drv-q"
          className="tk-input"
          placeholder="Rechercher dans Drive (nom, contenu, texte reconnu)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </form>
    </div>
  );
}

/** The Tunako bar, Drive's own bar, the folder tree and the page. */
export function Shell() {
  const admin = useAdmin();
  const user = useUser();
  const drive = useDrive();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const here = pathname === '/' || pathname.startsWith('/f/') ? pathname : '/';
  const probe = async () => (await drive.request('/api/quarantine')).ok;
  // The browser page opens the folder form or the file picker when it sees `?new=`.
  const create: CreateAction[] = [
    { app: 'drive', label: 'Téléverser des fichiers', onSelect: () => navigate(`${here}?new=upload`) },
    { app: 'drive', label: 'Nouveau dossier', onSelect: () => navigate(`${here}?new=folder`) },
  ];
  return (
    <div className="tk-page drv" data-user={user.id}>
      <TunakoBar create={create} paths={BAR_PATHS} isAdminProbe={probe} />
      <AppBar admin={admin} />
      <div className="drv-body">
        <Sidebar />
        <main className="drv-main" id="main">
          <Outlet />
        </main>
      </div>
      <UploadPanel />
    </div>
  );
}
