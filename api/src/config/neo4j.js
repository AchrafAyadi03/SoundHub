/* =====================================================================
 * config/neo4j.js : connexion à Neo4j et petites fonctions utilitaires
 * ---------------------------------------------------------------------
 * Cas d'utilisation : stocker le RÉSEAU SOCIAL de SoundHub sous forme de
 * graphe. Chaque compte MongoDB devient un nœud (:User {id}) et chaque
 * abonnement une relation (:User)-[:FOLLOWS]->(:User).
 *   - MongoDB reste la source de vérité des comptes (mot de passe, email...).
 *   - Neo4j ne garde que l'identifiant, le pseudo et l'avatar, pour répondre
 *     vite aux questions de réseau (abonnés, amis, suggestions, chemins).
 *
 * Variables .env : NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD, NEO4J_DATABASE (facultatif)
 * Si ton projet Neo4j utilise d'autres noms, change LABEL et REL ci-dessous.
 * ===================================================================== */
const neo4j = require('neo4j-driver');

/* Noms utilisés dans toutes les requêtes Cypher (valeurs fixes, jamais
 * issues d'une saisie utilisateur : l'interpolation est donc sûre). */
const LABEL = 'User';
const REL = 'FOLLOWS';

/* ---------------------------------------------------------------------
 * Connexion : un seul "driver" pour toute l'application (il gère lui-même
 * un pool de connexions). Il ne se connecte réellement qu'à la première
 * requête, donc l'API démarre même si Neo4j n'est pas encore prêt.
 * ------------------------------------------------------------------- */
const driver = neo4j.driver(
  process.env.NEO4J_URI || 'bolt://127.0.0.1:7687',
  neo4j.auth.basic(process.env.NEO4J_USERNAME || 'neo4j', process.env.NEO4J_PASSWORD || 'neo4j')
);
const DATABASE = process.env.NEO4J_DATABASE || undefined;

/* Neo4j renvoie ses entiers dans un type spécial (Integer) : on les
 * convertit en nombres JavaScript ordinaires, y compris dans les listes
 * et objets imbriqués. */
function plain(value) {
  if (neo4j.isInt(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

/* Les paramètres SKIP et LIMIT doivent être de vrais entiers Neo4j. */
const int = (n) => neo4j.int(Math.trunc(Number(n) || 0));

/* ---------------------------------------------------------------------
 * run : exécute une requête Cypher et renvoie un tableau d'objets simples.
 * Cas d'utilisation : toutes les routes sociales passent par cette fonction.
 *   run('MATCH (u:User {id:$id}) RETURN u.username AS username', { id })
 * Passer { write: true } pour les requêtes qui modifient le graphe.
 * La session est toujours refermée, même en cas d'erreur.
 * ------------------------------------------------------------------- */
async function run(query, params = {}, { write = false } = {}) {
  const session = driver.session({
    ...(DATABASE ? { database: DATABASE } : {}),
    defaultAccessMode: write ? neo4j.session.WRITE : neo4j.session.READ,
  });
  try {
    const result = await session.run(query, params);
    return result.records.map((record) => plain(record.toObject()));
  } finally {
    await session.close();
  }
}

/* ---------------------------------------------------------------------
 * ensureSchema : crée la contrainte d'unicité sur l'identifiant.
 * Cas d'utilisation : appelée une fois au démarrage. Elle empêche les
 * doublons d'utilisateurs et accélère toutes les recherches par id.
 * (sans effet si la contrainte existe déjà)
 * ------------------------------------------------------------------- */
async function ensureSchema() {
  try {
    await run(
      `CREATE CONSTRAINT user_id_unique IF NOT EXISTS FOR (u:${LABEL}) REQUIRE u.id IS UNIQUE`,
      {},
      { write: true }
    );
    console.log('Neo4j connecté (contrainte User.id vérifiée)');
  } catch (err) {
    console.warn(`Neo4j indisponible pour le moment : ${err.message}`);
  }
}

/* ---------------------------------------------------------------------
 * syncUser : crée ou met à jour le nœud d'un compte MongoDB.
 * Cas d'utilisation : à l'inscription, avant un abonnement, et dans le
 * script de rattrapage. Accepte un document Mongoose ou un objet simple.
 * ------------------------------------------------------------------- */
async function syncUser(user) {
  await run(
    `MERGE (u:${LABEL} {id: $id}) SET u.username = $username, u.avatarUrl = $avatarUrl`,
    {
      id: String(user._id || user.id),
      username: user.username,
      avatarUrl: user.avatarUrl || null,
    },
    { write: true }
  );
}

/* ---------------------------------------------------------------------
 * followingAmong : parmi une liste d'identifiants, lesquels le visiteur suit-il ?
 * Cas d'utilisation : afficher « Suivi » ou « Suivre » sur chaque auteur du
 * fil communautaire, avec UNE seule requête pour toute la page.
 * Si Neo4j est en panne, renvoie un ensemble vide : le fil reste affiché.
 * ------------------------------------------------------------------- */
async function followingAmong(viewerId, ids) {
  const followed = new Set();
  const list = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!viewerId || list.length === 0) return followed;
  try {
    const rows = await run(
      `MATCH (v:${LABEL} {id: $viewer})-[:${REL}]->(u:${LABEL}) WHERE u.id IN $ids RETURN u.id AS id`,
      { viewer: String(viewerId), ids: list }
    );
    rows.forEach((row) => followed.add(row.id));
  } catch (err) {
    console.warn(`Neo4j : état des abonnements indisponible (${err.message})`);
  }
  return followed;
}

/* Fermeture propre du pool de connexions à l'arrêt du serveur (Ctrl + C). */
process.on('SIGINT', async () => {
  await driver.close().catch(() => {});
  process.exit(0);
});

module.exports = { driver, run, int, LABEL, REL, ensureSchema, syncUser, followingAmong };