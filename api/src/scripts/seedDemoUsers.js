require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const bcrypt = require('bcrypt');
const mongoose = require('mongoose');
const User = require('../models/User');
const { run, ensureSchema, driver, LABEL, REL } = require('../config/neo4j');

const BATCH_SIZE = 500;
const CSV_PATH = path.join(__dirname, '..', '..', '..', 'imports', 'users.csv');

function readDemoUsers() {
  const rows = parse(fs.readFileSync(CSV_PATH), {
    bom: true,
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });

  if (!rows.length) throw new Error(`Le fichier ${CSV_PATH} ne contient aucun utilisateur`);

  return rows.map((row, index) => {
    const username = String(row.username || '').trim();
    const email = String(row.email || '').trim().toLowerCase();
    if (!username || !email) {
      throw new Error(`Ligne ${index + 2} invalide : username et email sont requis`);
    }
    return { username, email };
  });
}

async function insertMissingUsers(rows, passwordHash) {
  let inserted = 0;

  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    const existing = await User.find({
      $or: [
        { username: { $in: batch.map((user) => user.username) } },
        { email: { $in: batch.map((user) => user.email) } },
      ],
    }).select('username email').lean();
    const usernames = new Set(existing.map((user) => user.username));
    const emails = new Set(existing.map((user) => user.email.toLowerCase()));
    const newUsers = [];

    for (const user of batch) {
      if (usernames.has(user.username) || emails.has(user.email)) continue;
      usernames.add(user.username);
      emails.add(user.email);
      newUsers.push({ ...user, passwordHash });
    }

    if (newUsers.length) {
      await User.insertMany(newUsers, { ordered: true });
      inserted += newUsers.length;
    }
  }

  return inserted;
}

async function syncDemoNetwork(rows) {
  const users = [];
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    const found = await User.find({ username: { $in: batch.map((user) => user.username) } })
      .select('_id username avatarUrl')
      .lean();
    users.push(...found);
  }

  const byUsername = new Map(users.map((user) => [user.username, user]));
  const orderedUsers = rows.map((row) => byUsername.get(row.username)).filter(Boolean);

  await ensureSchema();
  for (let start = 0; start < orderedUsers.length; start += BATCH_SIZE) {
    const batch = orderedUsers.slice(start, start + BATCH_SIZE).map((user) => ({
      id: String(user._id),
      username: user.username,
      avatarUrl: user.avatarUrl || null,
    }));
    await run(
      `UNWIND $users AS x
       MERGE (u:${LABEL} {id: x.id})
       SET u.username = x.username, u.avatarUrl = x.avatarUrl`,
      { users: batch },
      { write: true }
    );
  }

  const edges = [];
  const neighborsPerUser = Math.min(3, Math.max(orderedUsers.length - 1, 0));
  for (let index = 0; index < orderedUsers.length; index += 1) {
    for (let offset = 1; offset <= neighborsPerUser; offset += 1) {
      edges.push({
        from: String(orderedUsers[index]._id),
        to: String(orderedUsers[(index + offset) % orderedUsers.length]._id),
      });
    }
  }

  for (let start = 0; start < edges.length; start += BATCH_SIZE) {
    await run(
      `UNWIND $edges AS edge
       MATCH (a:${LABEL} {id: edge.from}), (b:${LABEL} {id: edge.to})
       MERGE (a)-[:${REL}]->(b)`,
      { edges: edges.slice(start, start + BATCH_SIZE) },
      { write: true }
    );
  }

  return { users: orderedUsers.length, relations: edges.length };
}

async function main() {
  const rows = readDemoUsers();
  await mongoose.connect(process.env.MONGO_URI);

  const seedPassword = process.env.DEMO_USERS_PASSWORD || crypto.randomBytes(32).toString('hex');
  const passwordHash = await bcrypt.hash(seedPassword, 10);
  const inserted = await insertMissingUsers(rows, passwordHash);
  const network = await syncDemoNetwork(rows);

  console.log(`${inserted} compte(s) ajouté(s) dans MongoDB (${rows.length} lignes CSV).`);
  console.log(`${network.users} nœud(s) synchronisé(s), ${network.relations} relation(s) FOLLOWS vérifiée(s) dans Neo4j.`);
  if (!process.env.DEMO_USERS_PASSWORD) {
    console.log('Mot de passe non défini : les comptes importés ne peuvent pas se connecter.');
  } else {
    console.log('Les nouveaux comptes utilisent DEMO_USERS_PASSWORD.');
  }
}

main()
  .catch((err) => {
    console.error('Échec de l’import des utilisateurs de démonstration :', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    await driver.close().catch(() => {});
  });
