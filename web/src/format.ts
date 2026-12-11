export function bytes(n: number): string {
  if (n < 1024) return `${n} o`;
  const units = ['Ko', 'Mo', 'Go', 'To'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toLocaleString('fr-FR', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${units[i]}`;
}

export const date = (iso: string) =>
  new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('fr-FR', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** A short label for a mime type, as the list shows it. */
export function kindOf(mime: string, name: string): string {
  if (mime === 'application/pdf') return 'PDF';
  if (mime.startsWith('image/')) return 'Image';
  if (mime.startsWith('video/')) return 'Vidéo';
  if (mime.startsWith('audio/')) return 'Audio';
  if (mime.startsWith('text/csv') || /\.(xlsx?|ods)$/i.test(name)) return 'Tableur';
  if (/\.(pptx?|odp)$/i.test(name)) return 'Présentation';
  if (/\.(docx?|odt)$/i.test(name)) return 'Document';
  if (mime.startsWith('text/')) return 'Texte';
  return 'Fichier';
}

export const ACTIONS: Record<string, string> = {
  created: 'a créé le fichier',
  renamed: 'a renommé le fichier',
  moved: 'a déplacé le fichier',
  copied: 'a copié le fichier',
  'version-added': 'a enregistré une version',
  'version-restored': 'a restauré une version',
  shared: 'a partagé le fichier',
  unshared: 'a retiré un partage',
  'link-created': 'a créé un lien externe',
  'link-updated': 'a modifié un lien externe',
  'link-revoked': 'a révoqué un lien externe',
  'link-opened': 'a ouvert le lien',
  downloaded: 'a téléchargé le fichier',
  trashed: 'a mis le fichier à la corbeille',
  restored: 'a restauré le fichier',
};
