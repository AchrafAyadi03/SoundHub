/* =====================================================================
 * routes/social.js : réseau social (abonnements, amis, suggestions) avec Neo4j
 * ---------------------------------------------------------------------
 * Montage dans server.js :
 *   app.use('/api/social', require('./src/routes/social'));
 *
 * Modèle de graphe :   (:User {id, username, avatarUrl})-[:FOLLOWS]->(:User)
 *   - « abonnement »  : A suit B                  (relation orientée)
 *   - « ami »         : A suit B ET B suit A      (relation réciproque)
 *
 * Règles d'accès :
 *   - INVITÉ     : peut consulter les profils, abonnés/abonnements et populaires.
 *   - CONNECTÉ   : peut suivre / ne plus suivre, et obtenir des suggestions.
 * ===================================================================== */
const router = require('express').Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const redis = require('../config/redis');
const { auth, optionalAuth } = require('../middleware/auth');
const { run, int, syncUser, followingAmong, LABEL, REL } = require('../config/neo4j');

/* ---------------------------------------------------------------------
 * UTILITAIRES
 * Cas d'utilisation : validations et mise en forme réutilisées par les routes.
 * ------------------------------------------------------------------- */
const isId = (id) => mongoose.isValidObjectId(id);
const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const clean = (v) => String(v == null ? '' : v).trim();
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const viewerOf = (req) => (req.user ? req.user.sub : ''); // '' ne correspond à aucun nœud

/* Pagination : ?page=1&limit=20 (limite bornée à 50). */
function paging(req) {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  return { page, limit, skip: (page - 1) * limit };
}

/* Anti-abus : 100 abonnements / désabonnements par heure et par utilisateur. */
async function followLimiter(req, res, next) {
  try {
    const key = `followlimit:${req.user.sub}`;
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, 60 * 60);
    if (count > 100) return res.status(429).json({ error: 'Trop d\'actions, réessayez plus tard' });
    next();
  } catch (err) {
    next(err);
  }
}

/* Fragment Cypher commun : colonnes d'un utilisateur renvoyées au front.
 * `followedByMe` indique si le visiteur courant suit déjà cette personne. */
const USER_COLUMNS = `
  u.id AS id, u.username AS username, u.avatarUrl AS avatarUrl,
  f IS NOT NULL AS followedByMe`;

/* ---------------------------------------------------------------------
 * 1. SUIVRE UN UTILISATEUR (connecté)
 * Cas d'utilisation : bouton « Suivre » sur un profil, un post ou une
 * suggestion. Crée la relation (moi)-[:FOLLOWS]->(lui). Répéter l'appel ne
 * crée pas de doublon (MERGE). Les deux comptes sont d'abord synchronisés
 * depuis MongoDB, ce qui vérifie aussi que la personne existe.
 * POST /api/social/follow/:userId
 * ------------------------------------------------------------------- */
router.post('/follow/:userId', auth, followLimiter, asyncH(async (req, res) => {
  const me = req.user.sub;
  const target = req.params.userId;
  if (!isId(target)) return res.status(400).json({ error: 'Identifiant invalide' });
  if (target === me) return res.status(400).json({ error: 'Vous ne pouvez pas vous suivre vous-même' });

  const [meDoc, targetDoc] = await Promise.all([
    User.findById(me).select('username avatarUrl').lean(),
    User.findById(target).select('username avatarUrl').lean(),
  ]);
  if (!meDoc) return res.status(401).json({ error: 'Compte introuvable' });
  if (!targetDoc) return res.status(404).json({ error: 'Utilisateur introuvable' });

  await syncUser(meDoc);
  await syncUser(targetDoc);
  await run(
    `MATCH (a:${LABEL} {id: $me}), (b:${LABEL} {id: $target})
     MERGE (a)-[r:${REL}]->(b)
     ON CREATE SET r.since = datetime()`,
    { me, target },
    { write: true }
  );
  const [{ followers }] = await run(
    `MATCH (:${LABEL})-[r:${REL}]->(b:${LABEL} {id: $target}) RETURN count(r) AS followers`,
    { target }
  );
  res.status(201).json({ following: true, followersCount: followers });
}));

/* ---------------------------------------------------------------------
 * 2. NE PLUS SUIVRE (connecté)
 * Cas d'utilisation : bouton « Suivi » qui devient « Suivre » au clic.
 * Supprime la relation (sans erreur si elle n'existait pas).
 * DELETE /api/social/follow/:userId
 * ------------------------------------------------------------------- */
router.delete('/follow/:userId', auth, followLimiter, asyncH(async (req, res) => {
  const target = req.params.userId;
  if (!isId(target)) return res.status(400).json({ error: 'Identifiant invalide' });

  await run(
    `MATCH (:${LABEL} {id: $me})-[r:${REL}]->(:${LABEL} {id: $target}) DELETE r`,
    { me: req.user.sub, target },
    { write: true }
  );
  const [{ followers }] = await run(
    `MATCH (:${LABEL})-[r:${REL}]->(b:${LABEL} {id: $target}) RETURN count(r) AS followers`,
    { target }
  );
  res.json({ following: false, followersCount: followers });
}));

/* ---------------------------------------------------------------------
 * 3. SUGGESTIONS « PERSONNES QUE VOUS POURRIEZ CONNAÎTRE » (connecté)
 * Cas d'utilisation : encart « À suivre ». Requête de graphe : les amis de
 * mes abonnements que je ne suis pas encore, classés par nombre de
 * relations en commun (avec les noms de 3 d'entre elles). S'il n'y en a
 * aucune (réseau vide), on propose les utilisateurs les plus suivis.
 * GET /api/social/suggestions?limit=10
 * ------------------------------------------------------------------- */
router.get('/suggestions', auth, asyncH(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 30);
  const me = req.user.sub;

  let items = await run(
    `MATCH (me:${LABEL} {id: $me})-[:${REL}]->(via:${LABEL})-[:${REL}]->(u:${LABEL})
     WHERE u.id <> $me AND NOT (me)-[:${REL}]->(u)
     WITH u, count(DISTINCT via) AS common, collect(DISTINCT via.username) AS vias
     RETURN u.id AS id, u.username AS username, u.avatarUrl AS avatarUrl,
            false AS followedByMe, common, vias[0..3] AS via
     ORDER BY common DESC, username
     LIMIT $limit`,
    { me, limit: int(limit) }
  );

  let source = 'network';
  if (items.length === 0) {
    source = 'popular';
    items = await run(
      `MATCH (u:${LABEL})
       WHERE u.id <> $me AND NOT (:${LABEL} {id: $me})-[:${REL}]->(u)
       OPTIONAL MATCH (u)<-[r:${REL}]-(:${LABEL})
       WITH u, count(r) AS followers
       RETURN u.id AS id, u.username AS username, u.avatarUrl AS avatarUrl,
              false AS followedByMe, followers
       ORDER BY followers DESC, username
       LIMIT $limit`,
      { me, limit: int(limit) }
    );
  }
  res.json({ source, items });
}));

/* ---------------------------------------------------------------------
 * 4. UTILISATEURS POPULAIRES (invité autorisé)
 * Cas d'utilisation : classement « Les plus suivis » sur la page d'accueil
 * du réseau. GET /api/social/popular?limit=10
 * ------------------------------------------------------------------- */
router.get('/popular', optionalAuth, asyncH(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 30);
  const items = await run(
    `MATCH (u:${LABEL})
     OPTIONAL MATCH (u)<-[r:${REL}]-(:${LABEL})
     WITH u, count(r) AS followers
     WHERE followers > 0 AND u.id <> $viewer
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     RETURN ${USER_COLUMNS}, followers
     ORDER BY followers DESC, username
     LIMIT $limit`,
    { viewer: viewerOf(req), limit: int(limit) }
  );
  res.json({ items });
}));

/* ---------------------------------------------------------------------
 * 5. RECHERCHER DES UTILISATEURS (invité autorisé)
 * Cas d'utilisation : barre « Trouver des personnes ». La recherche par
 * pseudo se fait dans MongoDB (liste complète des comptes) ; Neo4j indique
 * ensuite, en une seule requête, lesquels sont déjà suivis.
 * GET /api/social/search?q=texte
 * ------------------------------------------------------------------- */
router.get('/search', optionalAuth, asyncH(async (req, res) => {
  const q = clean(req.query.q).slice(0, 50);
  if (q.length < 2) return res.json({ items: [] });

  const filter = { username: { $regex: escapeRegex(q), $options: 'i' } };
  if (req.user) filter._id = { $ne: req.user.sub };
  const users = await User.find(filter).select('username avatarUrl').sort({ username: 1 }).limit(20).lean();

  const followed = await followingAmong(viewerOf(req), users.map((u) => String(u._id)));
  res.json({
    items: users.map((u) => ({
      id: String(u._id),
      username: u.username,
      avatarUrl: u.avatarUrl || null,
      followedByMe: followed.has(String(u._id)),
    })),
  });
}));

/* ---------------------------------------------------------------------
 * 6. PROFIL SOCIAL D'UN UTILISATEUR (invité autorisé)
 * Cas d'utilisation : en-tête de profil : nombre d'abonnés et d'abonnements,
 * et lien entre le visiteur et cette personne (je la suis ? elle me suit ?).
 * Un compte qui n'est pas encore dans le graphe y est ajouté à la volée.
 * GET /api/social/users/:userId
 * ------------------------------------------------------------------- */
router.get('/users/:userId', optionalAuth, asyncH(async (req, res) => {
  const id = req.params.userId;
  if (!isId(id)) return res.status(400).json({ error: 'Identifiant invalide' });

  const doc = await User.findById(id).select('username avatarUrl bio').lean();
  if (!doc) return res.status(404).json({ error: 'Utilisateur introuvable' });
  await syncUser(doc);

  const [row] = await run(
    `MATCH (u:${LABEL} {id: $id})
     OPTIONAL MATCH (u)-[:${REL}]->(o:${LABEL})
     WITH u, count(DISTINCT o) AS following
     OPTIONAL MATCH (i:${LABEL})-[:${REL}]->(u)
     WITH u, following, count(DISTINCT i) AS followers
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     OPTIONAL MATCH (u)-[b:${REL}]->(:${LABEL} {id: $viewer})
     RETURN following, followers, f IS NOT NULL AS followedByMe, b IS NOT NULL AS followsMe`,
    { id, viewer: viewerOf(req) }
  );
  res.json({
    id,
    username: doc.username,
    avatarUrl: doc.avatarUrl || null,
    bio: doc.bio || '',
    followingCount: row.following,
    followersCount: row.followers,
    followedByMe: row.followedByMe,
    followsMe: row.followsMe,
    isMe: !!req.user && req.user.sub === id,
  });
}));

/* ---------------------------------------------------------------------
 * 7. ABONNEMENTS D'UN UTILISATEUR (invité autorisé)
 * Cas d'utilisation : onglet « Abonnements » : les personnes qu'il suit.
 * GET /api/social/users/:userId/following?page=1&limit=20
 * ------------------------------------------------------------------- */
router.get('/users/:userId/following', optionalAuth, asyncH(async (req, res) => {
  if (!isId(req.params.userId)) return res.status(400).json({ error: 'Identifiant invalide' });
  const { page, limit, skip } = paging(req);
  const items = await run(
    `MATCH (:${LABEL} {id: $id})-[:${REL}]->(u:${LABEL})
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     RETURN ${USER_COLUMNS}
     ORDER BY username
     SKIP $skip LIMIT $limit`,
    { id: req.params.userId, viewer: viewerOf(req), skip: int(skip), limit: int(limit) }
  );
  res.json({ page, limit, items });
}));

/* ---------------------------------------------------------------------
 * 8. ABONNÉS D'UN UTILISATEUR (invité autorisé)
 * Cas d'utilisation : onglet « Abonnés » : les personnes qui le suivent.
 * GET /api/social/users/:userId/followers?page=1&limit=20
 * ------------------------------------------------------------------- */
router.get('/users/:userId/followers', optionalAuth, asyncH(async (req, res) => {
  if (!isId(req.params.userId)) return res.status(400).json({ error: 'Identifiant invalide' });
  const { page, limit, skip } = paging(req);
  const items = await run(
    `MATCH (u:${LABEL})-[:${REL}]->(:${LABEL} {id: $id})
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     RETURN ${USER_COLUMNS}
     ORDER BY username
     SKIP $skip LIMIT $limit`,
    { id: req.params.userId, viewer: viewerOf(req), skip: int(skip), limit: int(limit) }
  );
  res.json({ page, limit, items });
}));

/* ---------------------------------------------------------------------
 * 9. AMIS D'UN UTILISATEUR (invité autorisé)
 * Cas d'utilisation : onglet « Amis » : relations RÉCIPROQUES (il suit la
 * personne et elle le suit aussi).
 * GET /api/social/users/:userId/friends?page=1&limit=20
 * ------------------------------------------------------------------- */
router.get('/users/:userId/friends', optionalAuth, asyncH(async (req, res) => {
  if (!isId(req.params.userId)) return res.status(400).json({ error: 'Identifiant invalide' });
  const { page, limit, skip } = paging(req);
  const items = await run(
    `MATCH (a:${LABEL} {id: $id})-[:${REL}]->(u:${LABEL})-[:${REL}]->(a)
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     RETURN ${USER_COLUMNS}
     ORDER BY username
     SKIP $skip LIMIT $limit`,
    { id: req.params.userId, viewer: viewerOf(req), skip: int(skip), limit: int(limit) }
  );
  res.json({ page, limit, items });
}));

/* ---------------------------------------------------------------------
 * 10. UTILISATEURS LIÉS À UN UTILISATEUR (invité autorisé)
 * Cas d'utilisation : « Rechercher des utilisateurs liés à X » : toutes les
 * personnes reliées à X par 1 à 3 abonnements (dans les deux sens), avec
 * leur distance : 1 = relation directe, 2 = ami d'ami, etc. Filtre facultatif
 * par pseudo.
 * GET /api/social/users/:userId/related?q=texte&depth=2&page=1&limit=20
 * ------------------------------------------------------------------- */
router.get('/users/:userId/related', optionalAuth, asyncH(async (req, res) => {
  if (!isId(req.params.userId)) return res.status(400).json({ error: 'Identifiant invalide' });
  const { page, limit, skip } = paging(req);
  const depth = Math.min(Math.max(parseInt(req.query.depth, 10) || 2, 1), 3); // entier borné : sûr à interpoler
  const q = clean(req.query.q).slice(0, 50);

  const items = await run(
    `MATCH p = (a:${LABEL} {id: $id})-[:${REL}*1..${depth}]-(u:${LABEL})
     WHERE u.id <> $id AND ($q = '' OR toLower(u.username) CONTAINS toLower($q))
     WITH u, min(length(p)) AS distance
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     RETURN ${USER_COLUMNS}, distance
     ORDER BY distance, username
     SKIP $skip LIMIT $limit`,
    { id: req.params.userId, viewer: viewerOf(req), q, skip: int(skip), limit: int(limit) }
  );
  res.json({ page, limit, depth, items });
}));

/* ---------------------------------------------------------------------
 * 11. RELATIONS EN COMMUN ENTRE DEUX UTILISATEURS (invité autorisé)
 * Cas d'utilisation : « 5 relations en commun » : les personnes que A et B
 * suivent toutes les deux.
 * GET /api/social/users/:userId/mutual/:otherId
 * ------------------------------------------------------------------- */
router.get('/users/:userId/mutual/:otherId', optionalAuth, asyncH(async (req, res) => {
  const { userId, otherId } = req.params;
  if (!isId(userId) || !isId(otherId)) return res.status(400).json({ error: 'Identifiant invalide' });
  const items = await run(
    `MATCH (:${LABEL} {id: $a})-[:${REL}]->(u:${LABEL})<-[:${REL}]-(:${LABEL} {id: $b})
     OPTIONAL MATCH (:${LABEL} {id: $viewer})-[f:${REL}]->(u)
     RETURN ${USER_COLUMNS}
     ORDER BY username
     LIMIT 50`,
    { a: userId, b: otherId, viewer: viewerOf(req) }
  );
  res.json({ count: items.length, items });
}));

/* ---------------------------------------------------------------------
 * 12. DEGRÉS DE SÉPARATION (invité autorisé)
 * Cas d'utilisation : « Vous → Sara → Karim : 2 degrés ». Plus court chemin
 * entre deux utilisateurs, en suivant les abonnements dans les deux sens
 * (6 étapes maximum).
 * GET /api/social/users/:userId/path/:otherId
 * ------------------------------------------------------------------- */
router.get('/users/:userId/path/:otherId', optionalAuth, asyncH(async (req, res) => {
  const { userId, otherId } = req.params;
  if (!isId(userId) || !isId(otherId)) return res.status(400).json({ error: 'Identifiant invalide' });
  if (userId === otherId) return res.json({ connected: true, hops: 0, path: [] });

  const rows = await run(
    `MATCH (a:${LABEL} {id: $a}), (b:${LABEL} {id: $b})
     MATCH p = shortestPath((a)-[:${REL}*..6]-(b))
     RETURN length(p) AS hops, [n IN nodes(p) | {id: n.id, username: n.username}] AS path`,
    { a: userId, b: otherId }
  );
  if (rows.length === 0) return res.json({ connected: false, hops: null, path: [] });
  res.json({ connected: true, hops: rows[0].hops, path: rows[0].path });
}));

/* ---------------------------------------------------------------------
 * GESTION DES ERREURS NEO4J
 * Cas d'utilisation : si Neo4j est éteint ou si le mot de passe est faux,
 * le reste de l'API continue de fonctionner et ces routes répondent par un
 * message clair (503) au lieu d'un plantage.
 * ------------------------------------------------------------------- */
router.use((err, req, res, next) => {
  const code = String(err.code || '');
  if (code === 'ServiceUnavailable' || code === 'SessionExpired' || code.includes('Security')) {
    console.error(`Neo4j : ${err.message}`);
    return res.status(503).json({
      error: 'Réseau social indisponible : vérifiez que Neo4j est lancé et que NEO4J_URI, NEO4J_USER et NEO4J_PASSWORD sont corrects',
    });
  }
  next(err);
});

module.exports = router;