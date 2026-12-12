import { useEffect, useState } from 'react';
import { bytes } from './format';
import { useUploads } from './uploads';

/**
 * Upload progress (real) and the sync client's status panel. The desktop sync client is a separate, later
 * piece: its panel is shown as the mockup draws it, with a preview badge, and talks to nothing yet.
 */
export function UploadPanel() {
  const { items, clearDone } = useUploads();
  const [open, setOpen] = useState(true);
  const [sync, setSync] = useState(false);
  const running = items.filter((i) => i.state === 'uploading').length;
  const failed = items.some((i) => i.state === 'error');

  // Docked, never in the way: opens when an upload starts, folds by itself when all are done
  // (and stays open when one failed, so the reason is read).
  useEffect(() => {
    if (running > 0) setOpen(true);
    else if (!failed) setOpen(false);
  }, [running, failed]);
  if (items.length === 0 && !sync) {
    return (
      <button type="button" className="tk-btn tk-btn--small drv-syncbtn" onClick={() => setSync(true)}>
        État de la synchronisation
      </button>
    );
  }
  return (
    <aside
      className={`drv-uploads${open ? ' drv-uploads--open' : ''}`}
      aria-label="Envois et synchronisation"
    >
      <header>
        <strong>{running > 0 ? `${running} envoi(s) en cours` : 'Envois'}</strong>
        <button
          type="button"
          className="tk-btn tk-btn--ghost tk-btn--small"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          {open ? 'Réduire' : 'Afficher'}
        </button>
        <button
          type="button"
          className="tk-btn tk-btn--ghost tk-btn--small"
          onClick={() => {
            clearDone();
            setSync(false);
          }}
        >
          Fermer
        </button>
      </header>
      {open && (
        <>
          <ul className="tk-list" data-testid="uploads">
            {items.map((i) => (
              <li key={i.id} className="drv-upload">
                <div className="drv-upload__name">{i.name}</div>
                <progress max={i.size || 1} value={i.sent} aria-label={`Envoi de ${i.name}`} />
                <div className="tk-muted">
                  {i.state === 'error' ? (
                    <span className="tk-error">{i.error}</span>
                  ) : i.state === 'done' ? (
                    'Envoyé'
                  ) : (
                    `${bytes(i.sent)} sur ${bytes(i.size)}`
                  )}
                </div>
              </li>
            ))}
          </ul>
          <p className="tk-muted drv-upload__hint">
            Un envoi interrompu reprend où il s'est arrêté : seuls les morceaux manquants sont renvoyés.
            Limite par fichier : 500 Go, réglage de l'administrateur.
          </p>
          <section className="drv-sync" aria-label="Client de synchronisation">
            <h3>
              Tunako Sync <span className="tk-badge">Aperçu</span>
            </h3>
            <p className="tk-muted">
              Client de synchronisation écrit par Tunako, pour Windows, macOS et Linux. Il n'est pas encore
              installé sur ce poste : cet état s'affichera ici dès qu'il le sera.
            </p>
            <ul className="tk-list drv-sync__states">
              <li>Dans le cloud</li>
              <li>À jour</li>
              <li>Envoi</li>
              <li>Conflit</li>
            </ul>
          </section>
        </>
      )}
    </aside>
  );
}
