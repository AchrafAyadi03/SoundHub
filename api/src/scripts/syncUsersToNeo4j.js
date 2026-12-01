/* =====================================================================
 * scripts/syncUsersToNeo4j.js : copie les comptes MongoDB dans Neo4j
 * ---------------------------------------------------------------------
 * Cas d'utilisation : à lancer UNE FOIS pour les comptes créés avant
 * l'ajout de Neo4j (les nouveaux comptes sont synchronisés tout seuls).
 * Sans danger si relancé : MERGE ne crée jamais de doublon.
 *
 * Usage (depuis le dossier api) :   node scripts/syncUsersToNeo4j.js
 * ===================================================================== */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const User = require('../src/models/User');
const { run, ensureSchema, driver, LABEL } = require('../src/config/neo4j');

const BATCH = 500; // nombre de comptes envoyés à Neo4j par requête

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  await ensureSchema();

  let batch = [];
  let total = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await run(
      `UNWIND $users AS x
       MERGE (u:${LABEL} {id: x.id})
       SET u.username = x.username, u.avatarUrl = x.avatarUrl`,
      { users: batch },
      { write: true }
    );
    total += batch.length;
    batch = [];
  };

  // Lecture au fil de l'eau : fonctionne même avec des milliers de comptes.
  for await (const u of User.find().select('username avatarUrl').lean().cursor()) {
    batch.push({ id: String(u._id), username: u.username, avatarUrl: u.avatarUrl || null });
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  console.log(`${total} utilisateur(s) synchronisé(s) vers Neo4j`);
}

main()
  .catch((err) => { console.error('Échec de la synchronisation :', err.message); process.exitCode = 1; })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    await driver.close().catch(() => {});
  });