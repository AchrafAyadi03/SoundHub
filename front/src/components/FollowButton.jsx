/* =====================================================================
 * src/components/FollowButton.jsx : bouton « Suivre / Suivi »
 * ---------------------------------------------------------------------
 * Cas d'utilisation : suivre ou ne plus suivre une personne depuis un post
 * de la communauté, la page « Mon réseau » ou un profil.
 *   - connecté : bascule immédiatement (mise à jour optimiste), puis annule
 *                si le serveur refuse ;
 *   - invité   : envoie vers /login ;
 *   - son propre compte : le bouton ne s'affiche pas.
 * Props : userId, following (état initial), onChange(nouvelEtat), compact.
 * ===================================================================== */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, UserPlus } from 'lucide-react';
import { http as api } from '../api';
import { useAuth } from '../context/AuthContext';
import '../styles/social.css';

export default function FollowButton({ userId, following = false, onChange, compact = false }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [on, setOn] = useState(!!following);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Reste synchronisé si le parent met à jour l'état (autre bouton pour la même personne).
  useEffect(() => setOn(!!following), [following]);

  if (user && user.id === userId) return null;

  async function toggle() {
    if (!user) {
      navigate('/login', { state: { from: { pathname: window.location.pathname } } });
      return;
    }
    const next = !on;
    setError('');
    setBusy(true);
    setOn(next); // mise à jour optimiste
    try {
      await api(`/social/follow/${userId}`, { method: next ? 'POST' : 'DELETE' });
      onChange?.(next);
    } catch (err) {
      setOn(!next); // le serveur a refusé : on revient en arrière
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="follow-wrap">
      <button
        type="button"
        className={`follow-btn ${on ? 'is-following' : ''} ${compact ? 'is-compact' : ''}`}
        onClick={toggle}
        disabled={busy}
        aria-pressed={on}
        title={error || undefined}
      >
        {on ? <Check size={14} /> : <UserPlus size={14} />}
        {/* « Suivi » devient « Ne plus suivre » au survol */}
        <span className="follow-label">{on ? 'Suivi' : 'Suivre'}</span>
        {on && <span className="follow-label-hover">Ne plus suivre</span>}
      </button>
      {error && <span className="follow-error" role="alert">{error}</span>}
    </span>
  );
}