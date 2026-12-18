const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');
const { MONGO_URI, MONGO_DB_NAME, DATA_DIR, STORES_DIR, ECOSYSTEM_DB } = require('./data-config');
const crypto = require('crypto');
const fileHashCache = {};

function getFileHash(filePath) {
  try {
    const data = fs.readFileSync(filePath);
    return crypto.createHash('md5').update(data).digest('hex');
  } catch (e) {
    return null;
  }
}
const COLLECTION_NAME = 'sqlite_file_backups';
const PREV_COLLECTION_NAME = 'sqlite_file_backups_prev';
const PREV_MIN_AGE_MS = 12 * 60 * 60 * 1000;

let client = null;
let restoreOk = false;
const restoreBlockedIds = {};

async function getClient() {
  if (client) return client;
  client = new MongoClient(MONGO_URI, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000
  });
  await client.connect();
  return client;
}

async function getCollection() {
  const c = await getClient();
  const db = c.db(MONGO_DB_NAME);
  return db.collection(COLLECTION_NAME);
}

function listAllDbFiles() {
  const files = [];

  if (fs.existsSync(ECOSYSTEM_DB)) {
    files.push({ id: 'ecosystem', filePath: ECOSYSTEM_DB });
  }

  if (fs.existsSync(STORES_DIR)) {
    fs.readdirSync(STORES_DIR).forEach(function (file) {
      if (path.extname(file).toLowerCase() === '.db') {
        files.push({
          id: 'store_' + file,
          filePath: path.join(STORES_DIR, file),
          fileName: file
        });
      }
    });
  }

  return files;
}

async function restoreAllDbFiles() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(STORES_DIR)) fs.mkdirSync(STORES_DIR, { recursive: true });

    const col = await getCollection();
    const docs = await col.find({}).toArray();

    docs.forEach(function (doc) {
      try {
        const buffer = Buffer.from(doc.data, 'base64');
        let targetPath;
        if (doc._id === 'ecosystem') {
          targetPath = ECOSYSTEM_DB;
        } else {
          targetPath = path.join(STORES_DIR, doc.fileName);
        }
        fs.writeFileSync(targetPath, buffer);
        fileHashCache[doc._id] = crypto.createHash('md5').update(buffer).digest('hex');
        console.log('[sqlite-cloud-sync] Restored: ' + (doc.fileName || 'ecosystem.db'));
      } catch (e) {
console.error('[sqlite-cloud-sync] Restore failed for ' + doc._id + ': ' + e.message);
        restoreBlockedIds[doc._id] = true;
      }
    });

console.log('[sqlite-cloud-sync] Restore complete. ' + docs.length + ' file(s) restored.');
    restoreOk = true;
  } catch (e) {
console.error('[sqlite-cloud-sync] Restore skipped: ' + e.message);
    throw e;
  }
}

async function backupAllDbFiles() {
  try {
    const col = await getCollection();
if (!restoreOk) {
      console.error('[sqlite-cloud-sync] Backup blocked: restore did not complete.');
      return;
    }
    const files = listAllDbFiles();
    let skipped = 0;
    let uploaded = 0;

    for (const file of files) {
      try {
if (restoreBlockedIds[file.id]) {
          console.error('[sqlite-cloud-sync] Backup blocked for ' + file.id + ': its restore failed.');
          skipped++;
          continue;
        }
        const currentHash = getFileHash(file.filePath);
        if (!currentHash) continue;

        // যদি আগের backup-এর সাথে hash same হয়, তাহলে কোনো change হয়নি - skip করো
        if (fileHashCache[file.id] === currentHash) {
          skipped++;
          continue;
        }

try {
          const prevCol = (await getClient()).db(MONGO_DB_NAME).collection(PREV_COLLECTION_NAME);
          const prevDoc = await prevCol.findOne({ _id: file.id }, { projection: { savedAt: 1 } });
          const prevAge = prevDoc && prevDoc.savedAt ? Date.now() - Date.parse(prevDoc.savedAt) : Infinity;
          if (!(prevAge < PREV_MIN_AGE_MS)) {
            const cur = await col.findOne({ _id: file.id });
            if (cur && cur.data) {
              await prevCol.replaceOne(
                { _id: file.id },
                { data: cur.data, fileName: cur.fileName || '', srcUpdatedAt: cur.updatedAt || '', savedAt: new Date().toISOString() },
                { upsert: true }
              );
            }
          }
        } catch (pe) {
          console.error('[sqlite-cloud-sync] Prev copy failed for ' + file.id + ': ' + pe.message);
        }
        const buffer = fs.readFileSync(file.filePath);
        const base64 = buffer.toString('base64');
        await col.updateOne(
          { _id: file.id },
          {
            $set: {
              data: base64,
              fileName: file.fileName || '',
              updatedAt: new Date().toISOString()
            }
          },
          { upsert: true }
        );
        fileHashCache[file.id] = currentHash;
        uploaded++;
      } catch (e) {
        console.error('[sqlite-cloud-sync] Backup failed for ' + file.id + ': ' + e.message);
      }
    }
    if (uploaded > 0 || skipped > 0) {
      console.log('[sqlite-cloud-sync] Backup cycle: ' + uploaded + ' uploaded, ' + skipped + ' skipped (no changes).');
    }
  } catch (e) {
    console.error('[sqlite-cloud-sync] Backup skipped: ' + e.message);
  }
}

module.exports = {
  restoreAllDbFiles,
  backupAllDbFiles
};
