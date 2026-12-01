/* =====================================================================
 * src/pages/People.jsx : page « Mon réseau » (Neo4j)
 * ---------------------------------------------------------------------
 * Cas d'utilisation (page réservée aux connectés, via <ProtectedRoute>) :
 *   - voir ses chiffres : abonnés et abonnements ;
 *   - Suggestions : « personnes que vous pourriez connaître » (graphe) ;
 *   - Abonnements / Abonnés / Amis (relations réciproques) ;
 *   - Rechercher : tout le monde (par pseudo) ou dans son réseau
 *     (amis d'amis, avec la distance) ;
 *   - « Chemin » : degrés de séparation avec une personne trouvée.
 * ===================================================================== */
import { useCallback, useEffect, useState } from 'react';
import { http as api } from '../api';
import { useAuth } from '../context/AuthContext';
import FollowButton from '../components/FollowButton';
import '../styles/social.css';

const TABS = [
  { id: 'suggestions', label: 'Suggestions' },
  { id: 'following', label: 'Abonnements' },
  { id: 'followers', label: 'Abonnés' },
  { id: 'friends', label: 'Amis' },
  { id: 'search', label: 'Rechercher' },
];

const EMPTY = {
  suggestions: 'Aucune suggestion pour le moment. Suivez quelques personnes depuis la communauté pour en recevoir.',
  following: 'Vous ne suivez encore personne.',
  followers: 'Personne ne vous suit encore.',
  friends: 'Aucun ami pour le moment : un ami est une personne que vous suivez et qui vous suit aussi.',
  search: 'Aucun résultat.',
};

/* Texte secondaire sous le pseudo : relations en commun, distance, popularité. */
function subtitle(item) {
  if (item.common) {
    const via = item.via?.length ? ` · via ${item.via.join(', ')}` : '';
    return `${item.common} relation${item.common > 1 ? 's' : ''} en commun${via}`;
  }
  if (item.followers != null) return `${item.followers} abonné${item.followers > 1 ? 's' : ''}`;
  if (item.distance) return item.distance === 1 ? 'Relation directe' : `Relation de ${item.distance}e degré`;
  return '';
}

/* ---------------------------------------------------------------------
 * UserRow : une personne avec son bouton Suivre (et le chemin si demandé).
 * ------------------------------------------------------------------- */
function UserRow({ item, onFollowChange, pathText, onPath }) {
  const hint = subtitle(item);
  return (
    <li className="user-row">
      <span className="avatar" aria-hidden="true">
        {item.avatarUrl ? <img src={item.avatarUrl} alt="" /> : item.username?.[0]?.toUpperCase() || '?'}
      </span>
      <div className="user-info">
        <strong>{item.username}</strong>
        {hint && <small>{hint}</small>}
        {pathText && <small className="user-path">{pathText}</small>}
      </div>
      {onPath && <button type="button" className="link-btn" onClick={() => onPath(item)}>Chemin</button>}
      <FollowButton userId={item.id} following={item.followedByMe} onChange={(v) => onFollowChange(item.id, v)} compact />
    </li>
  );
}

export default function People() {
  const { user } = useAuth();
  const [tab, setTab] = useState('suggestions');
  const [items, setItems] = useState([]);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('all'); // all = tout le monde, network = mon réseau
  const [paths, setPaths] = useState({});    // id -> texte du chemin

  /* Chiffres du profil (abonnés / abonnements), rechargés après chaque action. */
  const loadStats = useCallback(() => {
    api(`/social/users/${user.id}`).then(setStats).catch(() => {});
  }, [user.id]);
  useEffect(() => { loadStats(); }, [loadStats]);

  /* Charge la liste de l'onglet courant. La recherche attend 2 caractères
   * et patiente 300 ms après la frappe avant d'interroger le serveur. */
  useEffect(() => {
    let cancelled = false;
    const q = query.trim();

    let url;
    if (tab === 'suggestions') url = '/social/suggestions?limit=20';
    else if (tab === 'search') {
      if (q.length < 2 && !(scope === 'network' && q.length === 0)) { setItems([]); return undefined; }
      url = scope === 'network'
        ? `/social/users/${user.id}/related?depth=2&q=${encodeURIComponent(q)}`
        : `/social/search?q=${encodeURIComponent(q)}`;
    } else url = `/social/users/${user.id}/${tab}?limit=50`;

    setLoading(true);
    setError('');
    const timer = setTimeout(() => {
      api(url)
        .then((data) => { if (!cancelled) setItems(data.items || []); })
        .catch((e) => { if (!cancelled) { setItems([]); setError(e.message); } })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, tab === 'search' ? 300 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [tab, query, scope, user.id]);

  /* Met à jour la ligne concernée (sans la retirer, pour pouvoir re-suivre)
   * et rafraîchit les compteurs. */
  const onFollowChange = (id, value) => {
    setItems((list) => list.map((it) => (it.id === id ? { ...it, followedByMe: value } : it)));
    loadStats();
  };

  /* Degrés de séparation avec une personne (plus court chemin dans le graphe). */
  async function showPath(item) {
    setPaths((p) => ({ ...p, [item.id]: 'Recherche du chemin…' }));
    try {
      const r = await api(`/social/users/${user.id}/path/${item.id}`);
      const text = !r.connected
        ? 'Aucun lien dans votre réseau'
        : `${r.hops} degré${r.hops > 1 ? 's' : ''} : ${r.path.map((n, i) => (i === 0 ? 'Vous' : n.username)).join(' → ')}`;
      setPaths((p) => ({ ...p, [item.id]: text }));
    } catch (e) {
      setPaths((p) => ({ ...p, [item.id]: e.message }));
    }
  }

  return (
    <main className="people">
      <header className="people-head">
        <h1>Mon réseau</h1>
        {stats && (
          <ul className="people-stats">
            <li><strong>{stats.followersCount}</strong> abonné{stats.followersCount > 1 ? 's' : ''}</li>
            <li><strong>{stats.followingCount}</strong> abonnement{stats.followingCount > 1 ? 's' : ''}</li>
          </ul>
        )}
      </header>

      <nav className="people-tabs" aria-label="Sections du réseau">
        {TABS.map((t) => (
          <button key={t.id} type="button" className={tab === t.id ? 'is-active' : ''} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'search' && (
        <div className="people-search">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={scope === 'all' ? 'Rechercher un pseudo…' : 'Filtrer dans mon réseau (facultatif)…'}
            maxLength={50}
            autoFocus
          />
          <select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="Portée de la recherche">
            <option value="all">Tout le monde</option>
            <option value="network">Mon réseau (amis d'amis)</option>
          </select>
        </div>
      )}

      {error && <p className="people-error" role="alert">{error}</p>}
      {loading && <p className="people-hint">Chargement…</p>}
      {!loading && !error && items.length === 0 && (
        <p className="people-empty">
          {tab === 'search' && scope === 'all' && query.trim().length < 2 ? 'Tapez au moins 2 caractères.' : EMPTY[tab]}
        </p>
      )}

      <ul className="people-list">
        {items.map((item) => (
          <UserRow
            key={item.id}
            item={item}
            onFollowChange={onFollowChange}
            pathText={paths[item.id]}
            onPath={tab === 'search' ? showPath : undefined}
          />
        ))}
      </ul>
    </main>
  );
}