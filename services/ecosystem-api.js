var { getUserDb, listUserDbs, DB_PATH, provisionUserDb, MODULE_TABLES, generateId, getDb } = require('../lib/ecosystem-db');
var { aiChat, isAIConfigured } = require('./ai-provider');
var emailTemplates = require('./email-templates');
var { sendEmail } = require('./notifications');
var { isAdminEmail } = require('../lib/auth');
var QRCode = null;
try { QRCode = require('qrcode'); } catch (e) {
  console.error('[ecosystem-api] qrcode unavailable (' + (e && e.message) + '). QR image generation disabled but app keeps running.');
}

function sendConfirmationEmail(to, subject, html, silent) {
  if (!to) return;
  var email = String(to).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
  var p = sendEmail(email, subject, html);
  if (p && p.catch) p.catch(function(){}); else if (silent) {}
}
var KNOWN_MODULES = ['core','restaurant','pharmacy','hotel','barber','laundry','pos','gym','salon','tailor','website','whatsapp','qr-menu','invoice','accounting','crm','marketing','loyalty','hr-payroll','warehouses','supply-chain','scanner','parking','supershop'];
// Only the `core` storefront is free. All business modules require payment
// (or an approved free-trial coupon) — pay-per-module.
var FREE_MODULES = ['core'];

// Pay-per-module gate. A user may only enable modules that were granted to them
// (via payment or an approved trial) — `core` is free for everyone. Being
// `paid`/`Pro` alone does NOT unlock every module.
function canEnableModule(user, moduleKey, grantedModules) {
  if (moduleKey === 'core') return true;
  if (isAdminEmail(user.email)) return true;
  // Check subscription expiry with 3-day grace period
  if (user.subscriptionExpiry) {
    var expiryMs = new Date(user.subscriptionExpiry).getTime();
    var GRACE_MS = 3 * 24 * 60 * 60 * 1000;
    if (!isNaN(expiryMs) && Date.now() > expiryMs + GRACE_MS) return false;
  }
  var granted = Array.isArray(grantedModules) ? grantedModules : [];
  return granted.indexOf(moduleKey) !== -1;
}

function cleanOptions(raw) {
  var out = [];
  var used = {};
  (Array.isArray(raw) ? raw : []).slice(0, 10).forEach(function(g) {
    if (!g) return;
    var name = String(g.name || '').trim().slice(0, 40);
    var opts = [];
    (Array.isArray(g.options) ? g.options : []).slice(0, 30).forEach(function(o) {
      if (!o) return;
      var optName = String(o.name || '').trim().slice(0, 40);
      if (!optName) return;
      var id = String(o.id || '');
      if (!/^[a-z0-9]{4,20}$/.test(id) || used[id]) id = 'o' + Math.random().toString(36).slice(2, 10);
      used[id] = 1;
      opts.push({ id: id, name: optName, price: Math.min(Math.max(Number(o.price) || 0, 0), 1000000), ing_id: String(o.ing_id || '').slice(0, 60), ing_qty: Math.min(Math.max(Number(o.ing_qty) || 0, 0), 1000000) });
    });
    if (name && opts.length) out.push({ name: name, single: g.single === true, options: opts });
  });
  return out.length ? JSON.stringify(out) : '';
}
function parseBody(req, maxBytes) {
  return new Promise(function(resolve, reject) {
    var body = '';
req.on('data', function(chunk) { if (req.__tooLarge) return; body += chunk; if (maxBytes && body.length > maxBytes) { req.__tooLarge = true; body = ''; } });
    req.on('end', function() {
      try { resolve(JSON.parse(body || '{}')); }
      catch(e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function slugify(value) {
  return String(value || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function safeJson(value, fallback) {
  try {
    var parsed = typeof value === 'string' ? JSON.parse(value || '') : value;
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch(e) {
    return fallback;
  }
}

function normalizeStore(store) {
  if (!store) return store;
  store.services = safeJson(store.services_json, []);
  store.gallery = safeJson(store.gallery_json, []);
  delete store.services_json;
  delete store.gallery_json;
  return store;
}

function queueMessage(db, storeId, channel, recipient, message, relatedType, relatedId) {
  var id = 'msg_' + generateId();
  db.prepare('INSERT INTO customer_messages (id, store_id, channel, recipient, message, related_type, related_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, storeId, channel || 'web', recipient || '', message, relatedType || '', relatedId || '');
  return db.prepare('SELECT * FROM customer_messages WHERE id = ?').get(id);
}

var publicHits = {};
function publicRateLimited(req, key, maxHits, windowMs) {
  var xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  var ip = xff || (req.socket && req.socket.remoteAddress) || 'unknown';
  var now = Date.now();
  var bucket = ip + '|' + key;
  var list = (publicHits[bucket] || []).filter(function(t) { return now - t < windowMs; });
  if (list.length >= maxHits) { publicHits[bucket] = list; return true; }
  list.push(now);
  publicHits[bucket] = list;
  if (Math.random() < 0.01 && Object.keys(publicHits).length > 5000) { publicHits = {}; }
  return false;
}

function ownerId(user) {
  return user ? String(user.id || user.email || '') : '';
}

function canManageStore(user, store) {
  if (!user || !store) return false;
  if (user.isAdmin) return true;
  var id = ownerId(user);
  return Boolean(id && String(store.owner_id || '') === id);
}

function requireLogin(res, user) {
  if (user) return false;
  json(res, 401, { error: 'Unauthorized' });
  return true;
}

function requireStoreOwner(res, user, store) {
  if (canManageStore(user, store)) return false;
  json(res, 403, { error: 'Store owner only.' });
  return true;
}

function handleEcosystem(req, res, user) {
  var urlPath = req.url.split('?')[0];
  var method = req.method;
  var db = null;

  // ---- Per-user DB helpers -------------------------------------------
  // `db` is the acting user's own SQLite file with the global registry
  // ATTACHed as `reg`. Global tables are referenced as reg.stores /
  // reg.user_modules / reg.payments. Business tables live in the user's file.
  function ownerModules(ownerId) {
    if (!ownerId || !db) return [];
    try { return db.prepare('SELECT module_key FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(ownerId).map(function(r){ return r.module_key; }); } catch(e){ return []; }
  }
  function openUdb(ownerId) {
    var udb = getUserDb(ownerId, ownerModules(ownerId));
    try { udb.exec("ATTACH DATABASE '" + String(DB_PATH).replace(/'/g,"''") + "' AS reg"); } catch(e){}
    return udb;
  }
    function getStore(storeId) {
    try {
      var reg = require('../lib/ecosystem-db').getDb();
      var row = reg.prepare('SELECT * FROM stores WHERE id = ? OR slug = ?').get(storeId, storeId) || null;
      try { reg.close(); } catch(e) {}
      return row;
    } catch (e) {
      console.error('[getStore] failed:', e.message);
      return null;
    }
  }
  function switchToStoreOwner(storeId) {
    var s = getStore(storeId);
    if (!s) return null;
    if (db) { try { db.close(); } catch(e){} }
    db = openUdb(s.owner_id);
    return s;
  }
  function openOwnerDbs() {
    var out = [];
    listUserDbs().forEach(function(item){
      try {
        var udb = getUserDb(item.userId, []);
        try { udb.exec("ATTACH DATABASE '" + String(DB_PATH).replace(/'/g,"''") + "' AS reg"); } catch(e){}
        out.push(udb);
      } catch(e){}
    });
    return out;
  }
  // Run a business query against every owner's DB and merge results.
  function scanRows(sql, params) {
    var result = [];
    openOwnerDbs().forEach(function(udb){
      try { result = result.concat(udb.prepare(sql).all.apply(udb.prepare(sql), params || [])); } catch(e){}
      udb.close();
    });
    return result;
  }
  function scanOne(sql, params) {
    var found = null;
    openOwnerDbs().forEach(function(udb){
      if (found) { udb.close(); return; }
      try { found = udb.prepare(sql).get.apply(udb.prepare(sql), params || []); } catch(e){}
      udb.close();
    });
    return found;
  }
  function reviewStatsFor(storeId) {
    var s = getStore(storeId);
    if (!s) return { review_count: 0, avg_rating: 0 };
    var ownerDb = openUdb(s.owner_id);
    var stats;
    try { stats = ownerDb.prepare('SELECT COUNT(*) as cnt, COALESCE(AVG(rating),0) as avg FROM store_reviews WHERE store_id = ? AND is_approved = 1').get(storeId); } catch(e){ stats = { cnt: 0, avg: 0 }; }
    try { ownerDb.close(); } catch(e){}
    return { review_count: stats.cnt, avg_rating: Math.round(stats.avg * 10) / 10 };
  }
    function findGymStore(storeId) {
    if (!db) return null;
if (!storeId) return null;
var gs = getStore(storeId);
if (!gs) return null;
if (gs.type && gs.type !== 'gym') return null;
return gs;
    try { return db.prepare('SELECT * FROM reg.stores WHERE type = ? AND is_active = 1 ORDER BY created_at LIMIT 1').get('gym') || null; } catch(e){ return null; }
  }

  // ---- Advanced Inventory helper (stock +/- with history log) --------
function adjustStock(storeId, itemId, qtyChange, changeType, opts) {
    qtyChange = Number(qtyChange);
    if (!isFinite(qtyChange)) return { error: 'invalid_quantity' };
    opts = opts || {};
    var item = db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(itemId, storeId);
    if (!item) return null;
    var rawStock = Number(item.stock_qty);
    if (isNaN(rawStock)) rawStock = -1;
    var qtyBefore = rawStock < 0 ? 0 : rawStock;
var qtyAfter = Number((qtyBefore + qtyChange).toFixed(4));
    if (qtyAfter < 0) {
      if (!opts.allowNegative) return { error: 'insufficient_stock', available: qtyBefore };
      qtyAfter = 0;
    }
    db.prepare('UPDATE menu_items SET stock_qty = ? WHERE id = ?').run(qtyAfter, itemId);
    var historyId = 'ih_' + generateId();
    db.prepare('INSERT INTO inventory_history (id, store_id, item_id, item_name, change_type, qty_change, qty_before, qty_after, ref_type, ref_id, created_by, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
      .run(historyId, storeId, itemId, item.name, changeType, qtyChange, qtyBefore, qtyAfter, opts.refType || '', opts.refId || '', opts.createdBy || '', opts.reason || '');
    return { item_id: itemId, item_name: item.name, qty_before: qtyBefore, qty_after: qtyAfter, qty_change: qtyChange, history_id: historyId, was_untracked: rawStock < 0 };
  }
  // ----------------------------------------------------------------

return parseBody(req, user ? 8 * 1024 * 1024 : 256 * 1024).catch(function() { return {}; }).then(function(body) {
    if (req.__tooLarge) return json(res, 413, { error: 'Request too large.' });
    if (user && user.id) {
      try { db = openUdb(user.id); } catch (e) { console.error('[handleEcosystem] db init failed for user', user.id, e && e.stack); }
    }
    if (!db) {
      try {
        db = getDb();
        try { db.exec("ATTACH DATABASE '" + String(DB_PATH).replace(/'/g, "''") + "' AS reg"); } catch (e) {}
      } catch (e) { console.error('[handleEcosystem] registry db open failed', e && e.stack); }
    }
    // ============ USER MODULES ============
    if (urlPath === '/api/ecosystem/user-modules' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var userId = '';
      try { var u2 = new URL(req.url, 'http://localhost'); userId = u2.searchParams.get('user_id') || ''; } catch(e) {}
      if (!userId) return json(res, 400, { error: 'user_id is required.' });
      if (!user.isAdmin && userId !== ownerId(user) && userId !== user.email) return json(res, 403, { error: 'Forbidden.' });
      var modules = db.prepare('SELECT * FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(userId);
      // If subscription expired (beyond grace), only return core
      if (!isAdminEmail(user.email) && user.subscriptionExpiry) {
        var expiryMs = new Date(user.subscriptionExpiry).getTime();
        var GRACE_MS = 3 * 24 * 60 * 60 * 1000;
        if (!isNaN(expiryMs) && Date.now() > expiryMs + GRACE_MS) {
          modules = modules.filter(function(m){ return m.module_key === 'core'; });
        }
      }
      return json(res, 200, { ok: true, modules: modules });
    }

    if (urlPath === '/api/ecosystem/user-modules' && method === 'POST') {
      if (requireLogin(res, user)) return;
      if (!body.user_id || !body.module_key) return json(res, 400, { error: 'user_id and module_key are required.' });
      if (!user.isAdmin && body.user_id !== ownerId(user) && body.user_id !== user.email) return json(res, 403, { error: 'Forbidden.' });
      var targetGranted = db.prepare('SELECT module_key FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(body.user_id).map(function(r){ return r.module_key; });
      if (!canEnableModule(user, body.module_key, targetGranted)) return json(res, 403, { error: 'Upgrade required to enable this module.' });
      var existing = db.prepare('SELECT * FROM reg.user_modules WHERE user_id = ? AND module_key = ?').get(body.user_id, body.module_key);
      if (existing) {
        db.prepare('UPDATE reg.user_modules SET enabled = ? WHERE id = ?').run(body.enabled !== undefined ? (body.enabled ? 1 : 0) : 1, existing.id);
      } else {
        var modId = 'umod_' + generateId();
        db.prepare('INSERT INTO reg.user_modules (id, user_id, module_key, enabled) VALUES (?, ?, ?, ?)').run(modId, body.user_id, body.module_key, body.enabled !== undefined ? (body.enabled ? 1 : 0) : 1);
      }
      // Provision the target user's DB with tables for this module.
      try { provisionUserDb(body.user_id, [body.module_key]); } catch(e) {}
      var allMods = db.prepare('SELECT * FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(body.user_id);
      return json(res, 200, { ok: true, modules: allMods });
    }

    // ============ GENERIC MEMBERSHIPS (customer view) ============
    // Returns the signed-in user's active memberships across ALL stores/modules,
    // surfacing both the new `memberships` table and legacy `gym_members`.
    if (urlPath === '/api/ecosystem/memberships' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var memUrl = null;
      try { memUrl = new URL(req.url, 'http://localhost'); } catch(e) {}
      var memStoreId = memUrl ? (memUrl.searchParams.get('store_id') || '') : '';
      var memNow = Date.now();
      var memSql, memParams;
      if (memStoreId) {
        // Owner view: list members of a specific store they own
        var memStore = getStore(memStoreId);
        if (!memStore) return json(res, 404, { error: 'Store not found.' });
        if (requireStoreOwner(res, user, memStore)) return;
        memSql = "SELECT m.id as id, m.store_id as store_id, m.member_email as member_email, m.name as name, m.phone as phone, m.module as module, m.plan as plan, m.plan_label as plan_label, m.price as price, m.status as status, m.start as start, m.expiry as expiry, m.member_code as member_code, s.name as store_name, s.type as store_type, s.logo_url as store_logo FROM memberships m LEFT JOIN reg.stores s ON s.id = m.store_id WHERE m.store_id = ? UNION ALL SELECT g.id, g.store_id, g.email as member_email, g.name, g.phone, 'gym', g.plan, g.plan, g.price, g.status, g.joined, g.expiry, '', s.name, s.type, s.logo_url FROM gym_members g LEFT JOIN reg.stores s ON s.id = g.store_id WHERE g.store_id = ?";
        memParams = [memStoreId, memStoreId];
      } else {
        // Customer view: the signed-in user's memberships across all stores
        var memEmail = String(user.email || '').trim().toLowerCase();
        if (!memEmail) return json(res, 400, { error: 'Account has no email.' });
        memSql = "SELECT m.id as id, m.store_id as store_id, m.member_email as member_email, m.name as name, m.phone as phone, m.module as module, m.plan as plan, m.plan_label as plan_label, m.price as price, m.status as status, m.start as start, m.expiry as expiry, m.member_code as member_code, s.name as store_name, s.type as store_type, s.logo_url as store_logo FROM memberships m LEFT JOIN reg.stores s ON s.id = m.store_id WHERE m.member_email = ? UNION ALL SELECT g.id, g.store_id, g.email as member_email, g.name, g.phone, 'gym', g.plan, g.plan, g.price, g.status, g.joined, g.expiry, '', s.name, s.type, s.logo_url FROM gym_members g LEFT JOIN reg.stores s ON s.id = g.store_id WHERE g.email = ?";
        memParams = [memEmail, memEmail];
      }
      var memRows = scanRows(memSql, memParams);
      var memRaw = memRows.map(function(r){
        var eff = String(r.status || 'Active');
        if (r.expiry) { var ex = new Date(r.expiry).getTime(); if (!isNaN(ex) && ex < memNow && eff !== 'Frozen') eff = 'Expired'; }
        return {
          id: r.id, store_id: r.store_id, member_email: r.member_email || '', store_name: r.store_name || 'Store', store_type: r.store_type || '',
          store_logo: r.store_logo || '', module: r.module || 'generic',
          plan: r.plan || '', plan_label: r.plan_label || r.plan || 'Member',
          price: r.price || 0, status: eff, start: r.start || '', expiry: r.expiry || '',
          member_code: r.member_code || '', name: r.name || '', phone: r.phone || ''
        };
      });
      // De-duplicate: prefer the richer `memberships` row over a legacy gym_members mirror
      var memSeen = {}; var memList = [];
      memRaw.forEach(function(m){
        var key = m.store_id + '|' + String(m.member_email || '').toLowerCase();
        if (memSeen[key]) return;
        memSeen[key] = true; memList.push(m);
      });
      memList.sort(function(a,b){ return (a.store_name || '').localeCompare(b.store_name || ''); });
      return json(res, 200, { memberships: memList });
    }

    // Owner registers a customer as a member of one of their stores. Also mirrors
    // into gym_members when module === 'gym' so existing gym flows keep working.
    if (urlPath === '/api/ecosystem/memberships' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var msId = String(body.store_id || '');
      var msEmail = String(body.member_email || '').trim().toLowerCase();
      if (!msId || !msEmail) return json(res, 400, { error: 'store_id and member_email are required.' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(msEmail)) return json(res, 400, { error: 'Invalid email.' });
      var msStore = getStore(msId);
      if (!msStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, msStore)) return;
switchToStoreOwner(msId);
var msModule = String(body.module || 'generic').slice(0, 30);
var msPlan = String(body.plan || '').slice(0, 120);
var msPlanLabel = String(body.plan_label || msPlan || 'Member').slice(0, 120);
var msPrice = Math.min(100000000, Math.max(0, Number(body.price) || 0));
var msStatus = String(body.status || 'Active').slice(0, 30);
var msStart = String(body.start || '').slice(0, 20);
var msExpiry = String(body.expiry || '').slice(0, 20);
var msCode = String(body.member_code || ('MB-' + generateId().slice(0, 10).toUpperCase())).slice(0, 40);
      var msId2 = 'mem_' + generateId();
      db.prepare("INSERT INTO memberships (id, store_id, user_id, member_email, name, phone, module, plan, plan_label, price, status, start, expiry, member_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))")
.run(msId2, msId, '', msEmail.slice(0, 200), String(body.name || '').slice(0, 200), String(body.phone || '').slice(0, 40), msModule, msPlan, msPlanLabel, msPrice, msStatus, msStart, msExpiry, msCode);
      if (msModule === 'gym') {
        try {
          db.prepare("INSERT INTO gym_members (id, store_id, email, name, phone, plan, price, expiry, status, joined, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')) ON CONFLICT(store_id, email) DO UPDATE SET name=excluded.name, phone=excluded.phone, plan=excluded.plan, price=excluded.price, expiry=excluded.expiry, status=excluded.status, updated_at=datetime('now')")
.run('gm_' + generateId(), msId, msEmail.slice(0, 200), String(body.name || '').slice(0, 200), String(body.phone || '').slice(0, 40), msPlan, msPrice, msExpiry, msStatus, msStart);
        } catch(e) {}
      }
      // Send the new member a branded welcome email (non-blocking)
      try {
        var et = require('./email-templates');
        var storeName = String(msStore.name || '');
        sendEmail(msEmail, 'You are now a member of ' + storeName + ' -Nexobiz360',
          et.membershipWelcomeEmail(String(body.name || msEmail), storeName, msPlanLabel, msExpiry, msCode, msPrice)).catch(function(){});
      } catch(e) {}
      return json(res, 200, { ok: true, id: msId2, member_code: msCode });
    }

    // ============ GENERIC QR IMAGE ============
    if (urlPath === '/api/ecosystem/qr' && method === 'GET') {
      var qrText = ''; var qrSize = 240;
      try { var qrUrl = new URL(req.url, 'http://localhost'); qrText = qrUrl.searchParams.get('text') || ''; qrSize = parseInt(qrUrl.searchParams.get('size') || '240', 10) || 240; } catch(e) {}
if (publicRateLimited(req, 'qr', 60, 60 * 60 * 1000)) return json(res, 429, { error: 'Too many requests. Please try again later.' });
if (!qrText) return json(res, 400, { error: 'text is required.' });
      if (qrText.length > 1000) return json(res, 400, { error: 'text is too long.' });
      qrSize = Math.min(Math.max(qrSize, 64), 1024);
      if (!QRCode) return json(res, 503, { error: 'qrcode package not installed on this server' });
      QRCode.toBuffer(qrText, { width: qrSize, margin: 2, errorCorrectionLevel: 'M' }, function(err, buf) {
        if (err) return json(res, 500, { error: 'qr generation failed' });
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(buf);
      });
      return;
    }

    if (urlPath === '/api/ecosystem/user-modules/bulk' && method === 'POST') {
      if (requireLogin(res, user)) return;
      if (!body.user_id || !Array.isArray(body.modules)) return json(res, 400, { error: 'user_id and modules array required.' });
      if (!user.isAdmin && body.user_id !== ownerId(user) && body.user_id !== user.email) return json(res, 403, { error: 'Forbidden.' });
      var bulkGranted = db.prepare('SELECT module_key FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(body.user_id).map(function(r){ return r.module_key; });
      for (var bi = 0; bi < body.modules.length; bi++) {
        if (!canEnableModule(user, body.modules[bi], bulkGranted)) return json(res, 403, { error: 'Upgrade required to enable module: ' + body.modules[bi] });
      }
      var insertMod = db.prepare('INSERT OR REPLACE INTO reg.user_modules (id, user_id, module_key, enabled) VALUES (?, ?, ?, 1)');
      var mods = [];
      body.modules.forEach(function(mk) {
        var existingRow = db.prepare('SELECT id FROM reg.user_modules WHERE user_id = ? AND module_key = ?').get(body.user_id, mk);
        if (existingRow) {
          db.prepare('UPDATE reg.user_modules SET enabled = 1 WHERE id = ?').run(existingRow.id);
        } else {
          insertMod.run('umod_' + generateId(), body.user_id, mk);
        }
      });
      try { provisionUserDb(body.user_id, body.modules); } catch(e) {}
      var allMods = db.prepare('SELECT * FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(body.user_id);
      return json(res, 200, { ok: true, modules: allMods });
    }

    if (urlPath === '/api/ecosystem/user-modules' && method === 'DELETE') {
      if (requireLogin(res, user)) return;
      if (!body.user_id || !body.module_key) return json(res, 400, { error: 'user_id and module_key required.' });
      if (!user.isAdmin && body.user_id !== ownerId(user) && body.user_id !== user.email) return json(res, 403, { error: 'Forbidden.' });
      db.prepare('UPDATE reg.user_modules SET enabled = 0 WHERE user_id = ? AND module_key = ?').run(body.user_id, body.module_key);
      var allMods = db.prepare('SELECT * FROM reg.user_modules WHERE user_id = ? AND enabled = 1').all(body.user_id);
      return json(res, 200, { ok: true, modules: allMods });
    }
 function findGymStore(storeId) {
    if (!db) return null;
if (!storeId) return null;
var gs = getStore(storeId);
if (!gs) return null;
if (gs.type && gs.type !== 'gym') return null;
return gs;
    try { return db.prepare('SELECT * FROM reg.stores WHERE type = ? AND is_active = 1 ORDER BY created_at LIMIT 1').get('gym') || null; } catch(e){ return null; }
  }

 
  
    // ============ DASHBOARD AGGREGATE ============
    if (urlPath === '/api/ecosystem/dashboard' && method === 'GET') {
      if (requireLogin(res, user)) return;
      try { db = openUdb(user.id); } catch(e) { console.error('[dashboard] db init failed:', e.message); return json(res, 500, { error: 'Database init failed' }); }
      var dashStores = [];
      if (user.isAdmin) {
        dashStores = db.prepare('SELECT * FROM reg.stores WHERE is_active = 1').all();
      } else {
        dashStores = db.prepare('SELECT * FROM reg.stores WHERE is_active = 1 AND owner_id = ?').all(ownerId(user));
      }
      var storeCount = dashStores.length;
      var typeCounts = {};
      var storeNameById = {};
      var storeTypeById = {};
      var storeIdsByOwner = {};
      dashStores.forEach(function(s) {
        typeCounts[s.type] = (typeCounts[s.type] || 0) + 1;
        storeNameById[s.id] = s.name;
        storeTypeById[s.id] = s.type;
        var oid = String(s.owner_id || '');
        if (!storeIdsByOwner[oid]) storeIdsByOwner[oid] = [];
        storeIdsByOwner[oid].push(s.id);
      });
      var storesByType = Object.keys(typeCounts).map(function(k) { return { type: k, cnt: typeCounts[k] }; });
      var totalOrders = 0, pendingOrders = 0, paidOrders = 0, unpaidOrders = 0, totalRevenue = 0, totalSubtotal = 0, totalTax = 0, totalDiscount = 0, reviewCount = 0, ratingSum = 0, menuItemCount = 0, categoryCount = 0;
      var recentOrders = [], recentReviews = [], ordersByStatus = {}, ratingDistribution = {}, revenueByStore = [];
      Object.keys(storeIdsByOwner).forEach(function(oid) {
        var sids = storeIdsByOwner[oid];
        var ph = sids.map(function() { return '?'; }).join(',');
        var scope = ' WHERE store_id IN (' + ph + ')';
        var udb = null;
        try { udb = openUdb(oid); } catch(e) { return; }
        var one = function(sql, params, fallback) { try { var st = udb.prepare(sql); return st.get.apply(st, params) || fallback; } catch(e) { return fallback; } };
        var many = function(sql, params) { try { var st = udb.prepare(sql); return st.all.apply(st, params); } catch(e) { return []; } };
        try {
totalOrders += Number(one('SELECT COUNT(*) as cnt FROM store_orders' + scope + " AND COALESCE(status,'') NOT IN ('void','cancelled')", sids, {}).cnt || 0);
          pendingOrders += Number(one('SELECT COUNT(*) as cnt FROM store_orders' + scope + " AND status = 'pending'", sids, {}).cnt || 0);
          paidOrders += Number(one('SELECT COUNT(*) as cnt FROM store_orders' + scope + " AND payment_status = 'paid'", sids, {}).cnt || 0);
          unpaidOrders += Number(one('SELECT COUNT(*) as cnt FROM store_orders' + scope + " AND payment_status = 'unpaid'", sids, {}).cnt || 0);
          var rev = one('SELECT COALESCE(SUM(total),0) as tr, COALESCE(SUM(subtotal),0) as ts, COALESCE(SUM(tax),0) as tt, COALESCE(SUM(discount),0)as td FROM store_orders' + scope + " AND COALESCE(status,'') NOT IN ('void','cancelled')", sids, {});
          totalRevenue += Number(rev.tr || 0);
          totalSubtotal += Number(rev.ts || 0);
          totalTax += Number(rev.tt || 0);
          totalDiscount += Number(rev.td || 0);
          var rv = one('SELECT COUNT(*) as cnt, COALESCE(SUM(rating),0) as sm FROM store_reviews' + scope + ' AND is_approved = 1', sids, {});
          reviewCount += Number(rv.cnt || 0);
          ratingSum += Number(rv.sm || 0);
          menuItemCount += Number(one('SELECT COUNT(*) as cnt FROM menu_items' + scope + ' AND is_available = 1', sids, {}).cnt || 0);
          categoryCount += Number(one('SELECT COUNT(*) as cnt FROM menu_categories' + scope, sids, {}).cnt || 0);
          many('SELECT status, COUNT(*) as cnt FROM store_orders' + scope + ' GROUP BY status', sids).forEach(function(r) {
            ordersByStatus[r.status] = (ordersByStatus[r.status] || 0) + r.cnt;
          });
          many('SELECT rating, COUNT(*) as cnt FROM store_reviews' + scope + ' AND is_approved = 1 GROUP BY rating', sids).forEach(function(r) {
            ratingDistribution[r.rating] = (ratingDistribution[r.rating] || 0) + r.cnt;
          });
          var ro = many('SELECT * FROM store_orders' + scope + ' ORDER BY created_at DESC LIMIT 10', sids);
          ro.forEach(function(o) {
            o.store_name = storeNameById[o.store_id] || '';
            o.items = many('SELECT * FROM order_items WHERE order_id = ?', [o.id]);
          });
          recentOrders = recentOrders.concat(ro);
          var rr = many('SELECT * FROM store_reviews' + scope + ' AND is_approved = 1 ORDER BY created_at DESC LIMIT 10', sids);
          rr.forEach(function(r) { r.store_name = storeNameById[r.store_id] || ''; });
          recentReviews = recentReviews.concat(rr);
          sids.forEach(function(sid) {
            var sr = one('SELECT COALESCE(SUM(total),0) as revenue, COUNT(*) as cnt FROM store_orders WHERE store_id = ? AND COALESCE(status,\'\') NOT IN (\'void\',\'cancelled\')', [sid], {});
            revenueByStore.push({ id: sid, name: storeNameById[sid], type: storeTypeById[sid], revenue: Number(sr.revenue || 0), order_count: Number(sr.cnt || 0) });
          });
        } finally {
          try { udb.close(); } catch(e) {}
        }
      });
      recentOrders = recentOrders.sort(function(a,b){ return String(b.created_at||'').localeCompare(String(a.created_at||'')); }).slice(0, 10);
      recentReviews = recentReviews.sort(function(a,b){ return String(b.created_at||'').localeCompare(String(a.created_at||'')); }).slice(0, 10);
      revenueByStore.sort(function(a,b){ return b.revenue - a.revenue; });
      var avgRating = reviewCount > 0 ? ratingSum / reviewCount : 0;
      var distArr = Object.keys(ratingDistribution).map(function(k){ return { rating: Number(k), cnt: ratingDistribution[k] }; }).sort(function(a,b){ return a.rating - b.rating; });
      var statusArr = Object.keys(ordersByStatus).map(function(k){ return { status: k, cnt: ordersByStatus[k] }; });
      return json(res, 200, {
        ok: true,
        stores: { count: storeCount, byType: storesByType },
        orders: { count: totalOrders, byStatus: statusArr, pending: pendingOrders, paid: paidOrders, unpaid: unpaidOrders, recent: recentOrders },
        revenue: { total: totalRevenue, subtotal: totalSubtotal, tax: totalTax, discount: totalDiscount, byStore: revenueByStore },
        reviews: { count: reviewCount, avgRating: Math.round(avgRating * 10) / 10, distribution: distArr, recent: recentReviews },
        menu: { items: menuItemCount, categories: categoryCount }
      });
    }

   // ============ STORES (registry - global) ============
if (urlPath === '/api/ecosystem/stores' && method === 'GET') {
  var type = '';
  try { var u = new URL(req.url, 'http://localhost'); type = u.searchParams.get('type') || ''; } catch(e) {}
  var stores;
  
  // ✅ FIX: Filter by owner unless admin

var pubCols = 'id, slug, name, type, description, address, phone, lat, lng, logo_url, cover_url, template_key, accent_color, tagline, opening_hours, is_active';
var myOwnerId = user ? user.id : null;
var isAdmin = user && user.isAdmin;

if (!user) {
  if (type) {
    stores = db.prepare('SELECT ' + pubCols + ' FROM reg.stores WHERE is_active = 1 AND type = ? ORDER BY name').all(type);
  } else {
    stores = db.prepare('SELECT ' + pubCols + ' FROM reg.stores WHERE is_active = 1 ORDER BY name').all();
  }
} else if (isAdmin) {
  if (type) {
    stores = db.prepare('SELECT * FROM reg.stores WHERE is_active = 1 AND type = ? ORDER BY name').all(type);
  } else {
    stores = db.prepare('SELECT * FROM reg.stores WHERE is_active = 1 ORDER BY name').all();
  }
} else {
  if (type) {
    stores = db.prepare('SELECT * FROM reg.stores WHERE is_active = 1 AND type = ? AND owner_id = ? ORDER BY name').all(type, myOwnerId);
  } else {
    stores = db.prepare('SELECT * FROM reg.stores WHERE is_active = 1 AND owner_id = ? ORDER BY name').all(myOwnerId);
  }
}
  stores.forEach(function(s) {
    var stats = reviewStatsFor(s.id);
    s.review_count = stats.review_count;
    s.avg_rating = stats.avg_rating;
    normalizeStore(s);
  });
  return json(res, 200, { ok: true, stores: stores });
}

    // ============ PUBLIC STORES (no auth) ============
    if (urlPath === '/api/ecosystem/stores/public' && method === 'GET') {
      var stores = db.prepare('SELECT id, slug, name, type, description, address, phone, lat, lng, logo_url, cover_url, template_key, accent_color, tagline, opening_hours, is_active FROM reg.stores WHERE is_active = 1 ORDER BY name').all();
      stores.forEach(function(s) {
        var stats = reviewStatsFor(s.id);
        s.review_count = stats.review_count;
        s.avg_rating = stats.avg_rating;
        normalizeStore(s);
      });
      return json(res, 200, { ok: true, stores: stores });
    }

    if (urlPath === '/api/ecosystem/stores/nearby' && method === 'GET') {
      var lat = parseFloat(new URL(req.url, 'http://localhost').searchParams.get('lat'));
      var lng = parseFloat(new URL(req.url, 'http://localhost').searchParams.get('lng'));
      var radius = parseFloat(new URL(req.url, 'http://localhost').searchParams.get('radius')) || 10;
      if (isNaN(lat) || isNaN(lng)) return json(res, 400, { error: 'lat and lng required' });
      var stores = db.prepare('SELECT id, slug, name, type, description, address, phone, lat, lng, logo_url, cover_url, template_key, accent_color, tagline FROM reg.stores WHERE is_active = 1 AND lat IS NOT NULL AND lng IS NOT NULL').all();
      function haversine(lat1, lng1, lat2, lng2) {
        var R = 6371;
        var dLat = (lat2 - lat1) * Math.PI / 180;
        var dLng = (lng2 - lng1) * Math.PI / 180;
        var a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng/2) * Math.sin(dLng/2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
      }
      stores = stores.map(function(s) {
        var dist = haversine(lat, lng, s.lat, s.lng);
        return Object.assign({}, s, { distance_km: Math.round(dist * 10) / 10 });
      }).filter(function(s) { return s.distance_km <= radius; })
        .sort(function(a, b) { return a.distance_km - b.distance_km; });
      stores.forEach(function(s) {
        var stats = reviewStatsFor(s.id);
        s.review_count = stats.review_count;
        s.avg_rating = stats.avg_rating;
        normalizeStore(s);
      });
      return json(res, 200, { ok: true, stores: stores });
    }

        if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+$/) && method === 'GET') {
      var storeId = urlPath.split('/').pop();
      var store = switchToStoreOwner(storeId);
      if (!store) return json(res, 404, { error: 'Store not found.' });
      var reviewStats = reviewStatsFor(storeId);
      store.review_count = reviewStats.review_count;
      store.avg_rating = reviewStats.avg_rating;
      var categories = [];
      try { categories = db.prepare('SELECT * FROM menu_categories WHERE store_id = ? ORDER BY sort_order').all(storeId); } catch(e) {}
      categories.forEach(function(cat) {
        try { cat.items = db.prepare('SELECT * FROM menu_items WHERE category_id = ? AND is_available = 1 ORDER BY sort_order').all(cat.id); } catch(e){ cat.items = []; }
      });
store.menu_categories = categories;
      if (!canManageStore(user, store)) {
        categories.forEach(function(cat) {
cat.items = (cat.items || []).filter(function(it) { return it.is_visible_to_customers === undefined || it.is_visible_to_customers === null || Number(it.is_visible_to_customers) !== 0; });
cat.items.forEach(function(it) {
delete it.cost_price;
if (it.options_json) {
var pubOpts = safeJson(it.options_json, []);
pubOpts.forEach(function(g) { (g.options || []).forEach(function(o) { delete o.ing_id; delete o.ing_qty; }); });
it.options_json = JSON.stringify(pubOpts);
}
});
        });
        delete store.owner_id;
        delete store.trial_until;
        delete store.entry_qr_token;
      delete store.checkout_qr_token;
var pubSet = safeJson(store.settings_json, {});
store.tax_rate = Math.max(0, Math.min(100, Number(pubSet.taxRate) || 0));
store.service_rate = Math.max(0, Math.min(100, Number(pubSet.serviceCharge) || 0));
store.qr_bkash = String(pubSet.bkashNumber || '').slice(0, 20);
store.qr_nagad = String(pubSet.nagadNumber || '').slice(0, 20);
store.currency_symbol = String(pubSet.currencySymbol || '').slice(0, 8);
delete store.settings_json;
      }

      try { store.gym_plans = db.prepare('SELECT * FROM gym_plans WHERE store_id = ? ORDER BY price ASC').all(storeId); } catch(e){ store.gym_plans = []; }
      var normalizedStore = normalizeStore(store);
      if (normalizedStore && normalizedStore.settings_json === undefined) { normalizedStore.settings_json = store.settings_json || '{}'; }
      return json(res, 200, { ok: true, store: normalizedStore });
    }

    if (urlPath === '/api/ecosystem/stores' && method === 'POST') {
      if (requireLogin(res, user)) return;
      if (!body.name || !body.type) return json(res, 400, { error: 'Store name and type are required.' });
if (!/^[A-Za-z0-9_-]{1,30}$/.test(String(body.type))) return json(res, 400, { error: 'Invalid store type.' });
body.name = String(body.name).slice(0, 200);
body.description = String(body.description || '').slice(0, 2000);
body.address = String(body.address || '').slice(0, 500);
body.tagline = String(body.tagline || '').slice(0, 300);
      var id = 'store_' + generateId();
      var baseSlug = slugify(body.slug || body.name || id) || id;
      var slug = baseSlug;
      var n = 2;
      while (db.prepare('SELECT id FROM reg.stores WHERE slug = ?').get(slug)) {
        slug = baseSlug + '-' + n++;
      }
      db.prepare('INSERT INTO reg.stores (id, owner_id, name, type, description, address, phone, email, lat, lng, logo_url, cover_url, is_active, slug, template_key, accent_color, tagline, opening_hours, booking_enabled, ordering_enabled, ai_enabled, whatsapp_number, services_json, gallery_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, ownerId(user), body.name, body.type, body.description || '', body.address || '',String(body.phone || '').slice(0, 40), String(body.email || '').slice(0, 200), (isFinite(Number(body.lat)) && Math.abs(Number(body.lat)) <= 90 ? Number(body.lat) : 0), (isFinite(Number(body.lng)) && Math.abs(Number(body.lng)) <= 180 ? Number(body.lng) : 0), body.logo_url || '', body.cover_url || '', (body.is_active === false || body.active === false) ? 0 : 1, slug, String(body.template_key || 'clean').slice(0, 40), String(body.accent_color || '#0891b2').slice(0, 20), body.tagline || '', String(body.opening_hours || '').slice(0, 1000), body.booking_enabled === false ? 0 : 1, body.ordering_enabled === false ? 0 : 1, body.ai_enabled === false ? 0 : 1, body.whatsapp_number || body.phone || '', JSON.stringify(body.services || []), JSON.stringify(body.gallery || []));
      try { provisionUserDb(ownerId(user), [body.type]); } catch(e) {}
      try {
        var coreOwner = ownerId(user);
        var coreExists = db.prepare('SELECT id FROM reg.user_modules WHERE user_id = ? AND module_key = ?').get(coreOwner, 'core');
        if (!coreExists) {
          db.prepare('INSERT INTO reg.user_modules (id, user_id, module_key, enabled, created_at) VALUES (?, ?, ?, 1, datetime(\'now\'))')
            .run('um_core_' + generateId(), coreOwner, 'core');
        }
      } catch(e) {}
      var newStore = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(id);
      return json(res, 201, { ok: true, store: normalizeStore(newStore) });
    }

    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+$/) && method === 'PUT') {
      var storeId = urlPath.split('/').pop();
      var existing = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(storeId);
      if (!existing) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, existing)) return;
     if (body.type !== undefined && existing.type && String(body.type).toLowerCase() !== String(existing.type).toLowerCase()) return json(res, 400, { error: 'Store type cannot be changed.' });
      var fields = ['name','type','description','address','phone','email','lat','lng','logo_url','cover_url','is_active','template_key','accent_color','tagline','opening_hours','booking_enabled','ordering_enabled','ai_enabled','whatsapp_number'];
      fields.forEach(function(f) {
        if (body[f] !== undefined) existing[f] = body[f];
      });
if (body.type !== undefined && !/^[A-Za-z0-9_-]{1,30}$/.test(String(body.type))) return json(res, 400, { error: 'Invalid store type.' });
      existing.name = String(existing.name || '').trim().slice(0, 200) || 'Store';
      existing.description = String(existing.description || '').slice(0, 2000);
      existing.address = String(existing.address || '').slice(0, 500);
      existing.tagline = String(existing.tagline || '').slice(0, 300);
      existing.phone = String(existing.phone || '').slice(0, 40);
      existing.email = String(existing.email || '').slice(0, 200);
      if (body.lat !== undefined) { var putLat = Number(body.lat); existing.lat = isFinite(putLat) && Math.abs(putLat) <= 90 ? putLat : 0; }
      if (body.lng !== undefined) { var putLng = Number(body.lng); existing.lng = isFinite(putLng) && Math.abs(putLng) <= 180 ? putLng : 0; }
      if (body.slug !== undefined) {
  var putSlugBase = slugify(body.slug || existing.name) || existing.slug || storeId;
  var putSlug = putSlugBase;
  var putSlugN = 2;
  while (db.prepare('SELECT id FROM reg.stores WHERE slug = ? AND id <> ?').get(putSlug, storeId)) {
    putSlug = putSlugBase + '-' + putSlugN++;
  }
  existing.slug = putSlug;
}
      existing.services_json = JSON.stringify(Array.isArray(body.services) ? body.services : safeJson(existing.services_json, []));
      existing.gallery_json = JSON.stringify(Array.isArray(body.gallery) ? body.gallery : safeJson(existing.gallery_json, []));
      if (body.settings_json !== undefined) {
        existing.settings_json = typeof body.settings_json === 'string' ? body.settings_json : JSON.stringify(body.settings_json);
      } else if (existing.settings_json === undefined || existing.settings_json === null) {
        existing.settings_json = '{}';
      }
      db.prepare('UPDATE reg.stores SET name=?, type=?, description=?, address=?, phone=?, email=?, lat=?, lng=?, logo_url=?, cover_url=?, is_active=?, slug=?, template_key=?, accent_color=?, tagline=?, opening_hours=?, booking_enabled=?, ordering_enabled=?, ai_enabled=?, whatsapp_number=?, services_json=?, gallery_json=?, settings_json=?, updated_at=datetime(\'now\') WHERE id=?')
        .run(existing.name, existing.type, existing.description, existing.address, existing.phone, existing.email, existing.lat, existing.lng, existing.logo_url, existing.cover_url, existing.is_active, existing.slug || '', existing.template_key || 'clean', existing.accent_color || '#0891b2', existing.tagline || '', existing.opening_hours || '', existing.booking_enabled ? 1 : 0, existing.ordering_enabled ? 1 : 0, existing.ai_enabled ? 1 : 0, existing.whatsapp_number || '', existing.services_json, existing.gallery_json, existing.settings_json, storeId);
      var normalizedPut = normalizeStore(existing);
      if (normalizedPut && normalizedPut.settings_json === undefined) { normalizedPut.settings_json = existing.settings_json || '{}'; }
      return json(res, 200, { ok: true, store: normalizedPut });
    }

    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+$/) && method === 'DELETE') {
      var storeId = urlPath.split('/').pop();
      var existing = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(storeId);
      if (!existing) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, existing)) return;
      db.prepare('DELETE FROM reg.stores WHERE id = ?').run(storeId);
      return json(res, 200, { ok: true });
    }

    // ============ MENU CATEGORIES ============
    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/categories$/) && method === 'POST') {
      var storeId = urlPath.split('/')[4];
      var store = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(storeId);
      if (!store) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, store)) return;
var catPostName = String(body.name || '').trim().slice(0, 100);
      if (!catPostName) return json(res, 400, { error: 'Category name is required.' });
      var catId = 'cat_' + generateId();
      var maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 as next FROM menu_categories WHERE store_id = ?').get(storeId).next;
      db.prepare('INSERT INTO menu_categories (id, store_id, name, sort_order) VALUES (?, ?, ?, ?)').run(catId, storeId, catPostName, (isFinite(Number(body.sort_order)) && Number(body.sort_order)) || maxOrder);
      return json(res, 201, { ok: true, category: db.prepare('SELECT * FROM menu_categories WHERE id = ?').get(catId) });
    }

    if (urlPath.match(/^\/api\/ecosystem\/categories\/[^/]+$/) && method === 'DELETE') {
      var catId = urlPath.split('/').pop();
      var cat = db.prepare('SELECT c.*, s.owner_id FROM menu_categories c LEFT JOIN reg.stores s ON s.id = c.store_id WHERE c.id = ?').get(catId);
      if (requireStoreOwner(res, user, cat)) return;
      db.prepare('DELETE FROM menu_categories WHERE id = ?').run(catId);
      return json(res, 200, { ok: true });
    }

    // ============ MENU ITEMS ============
       if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/items$/) && method === 'POST') {
      var storeId = urlPath.split('/')[4];
      var store = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(storeId);
      if (!store) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, store)) return;
      if (!body.name || body.price === undefined) return json(res, 400, { error: 'Item name and price are required.' });
var menuPostPrice = Number(body.price);
if (!isFinite(menuPostPrice) || menuPostPrice < 0) return json(res, 400, { error: 'Invalid price.' });
if (menuPostPrice > 100000000) menuPostPrice = 100000000;
var menuPostStock = body.stock_qty === undefined ? -1 : Number(body.stock_qty);
if (!isFinite(menuPostStock) || menuPostStock < -1) return json(res, 400, { error: 'Invalid stock quantity.' });
if (menuPostStock > 100000000) menuPostStock = 100000000;
var menuPostCost = body.cost_price === undefined ? 0 : Number(body.cost_price);
if (!isFinite(menuPostCost) || menuPostCost < 0) return json(res, 400, { error: 'Invalid cost price.' });
if (menuPostCost > 100000000) menuPostCost = 100000000;
var categoryId = body.category_id || null;
      if (categoryId) {
        var menuPostCat = db.prepare('SELECT id FROM menu_categories WHERE id = ? AND store_id = ?').get(String(categoryId), storeId);
        if (!menuPostCat) return json(res, 400, { error: 'Invalid category.' });
        categoryId = menuPostCat.id;
      }
      if (!categoryId && body.category_name) {
        var catRow = db.prepare('SELECT id FROM menu_categories WHERE store_id = ? AND lower(name) = lower(?)').get(storeId, body.category_name);
        if (catRow) {
          categoryId = catRow.id;
        } else {
          categoryId = 'cat_' + generateId();
          var catMaxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 as next FROM menu_categories WHERE store_id = ?').get(storeId).next;
          db.prepare('INSERT INTO menu_categories (id, store_id, name, sort_order) VALUES (?, ?, ?, ?)').run(categoryId, storeId, String(body.category_name).slice(0, 100), catMaxOrder);
        }
      }
      var itemId = 'item_' + generateId();
      var maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 as next FROM menu_items WHERE store_id = ?').get(storeId).next;
      db.prepare('INSERT INTO menu_items (id, store_id, category_id, name, description, price, image_url, is_available, barcode, stock_qty, cost_price, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
.run(itemId, storeId, categoryId, String(body.name).slice(0, 200), String(body.description || '').slice(0, 2000), menuPostPrice, body.image_url || '', body.is_available !== undefined ? (body.is_available ? 1 : 0): 1, String(body.barcode || '').slice(0, 100), menuPostStock, menuPostCost, (isFinite(Number(body.sort_order)) && Number(body.sort_order)) || maxOrder);
if (body.is_visible_to_customers !== undefined) db.prepare('UPDATE menu_items SET is_visible_to_customers = ? WHERE id = ?').run(body.is_visible_to_customers ? 1 : 0, itemId);
if (body.unit !== undefined) db.prepare('UPDATE menu_items SET unit = ? WHERE id = ?').run(['kg','gram','litre','ml','pcs'].indexOf(String(body.unit)) > -1 ? String(body.unit) : '', itemId);
if (body.options !== undefined) { var optClean = cleanOptions(body.options); db.prepare('UPDATE menu_items SET options_json = ? WHERE id = ?').run(optClean, itemId); if (typeof existing !== 'undefined' && existing) existing.options_json = optClean; }
return json(res, 201, { ok: true, item: db.prepare('SELECT * FROM menu_items WHERE id = ?').get(itemId) });
    }

      if (urlPath.match(/^\/api\/ecosystem\/items\/[^/]+$/) && method === 'PUT') {
      var itemId = urlPath.split('/').pop();
      var existing = db.prepare('SELECT i.*, s.owner_id FROM menu_items i LEFT JOIN reg.stores s ON s.id = i.store_id WHERE i.id = ?').get(itemId);
      if (!existing) return json(res, 404, { error: 'Item not found.' });
      if (requireStoreOwner(res, user, existing)) return;
      if (body.name !== undefined) {
        var itemPutName = String(body.name).trim().slice(0, 200);
        if (!itemPutName) return json(res, 400, { error: 'Item name is required.' });
        existing.name = itemPutName;
      }
      if (body.description !== undefined) existing.description = String(body.description || '').slice(0, 2000);
if (body.price !== undefined) {
        var itemPutPrice = Number(body.price);
        if (!isFinite(itemPutPrice) || itemPutPrice < 0 || itemPutPrice > 100000000) return json(res, 400, { error: 'Invalid price.' });
        existing.price = itemPutPrice;
      }
if (body.category_id !== undefined) {
        if (body.category_id) {
          var itemPutCat = db.prepare('SELECT id FROM menu_categories WHERE id = ? AND store_id = ?').get(String(body.category_id), existing.store_id);
          if (!itemPutCat) return json(res, 400, { error: 'Invalid category.' });
        }
        existing.category_id = body.category_id;
      }
      if (body.category_name !== undefined && body.category_id === undefined) {
        var catRow2 = db.prepare('SELECT id FROM menu_categories WHERE store_id = ? AND lower(name) = lower(?)').get(existing.store_id, body.category_name);
        if (catRow2) {
          existing.category_id = catRow2.id;
        } else {
          var newCatId = 'cat_' + generateId();
          var catMaxOrder2 = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 as next FROM menu_categories WHERE store_id = ?').get(existing.store_id).next;
db.prepare('INSERT INTO menu_categories (id, store_id, name, sort_order) VALUES (?, ?, ?, ?)').run(newCatId, existing.store_id, String(body.category_name).slice(0, 100), catMaxOrder2);
          existing.category_id = newCatId;
        }
      }
      if (body.image_url !== undefined) existing.image_url = body.image_url;
      if (body.is_available !== undefined) existing.is_available = body.is_available ? 1 : 0;
if (body.barcode !== undefined) existing.barcode = String(body.barcode || '').slice(0, 100);
if (body.stock_qty !== undefined) {
        var itemPutStock = Number(body.stock_qty);
        if (!isFinite(itemPutStock) || itemPutStock < -1 || itemPutStock > 100000000) return json(res, 400, { error: 'Invalid stock quantity.' });
        existing.stock_qty = itemPutStock;
      }
     if (body.cost_price !== undefined) {
        var itemPutCost = Number(body.cost_price);
        if (!isFinite(itemPutCost) || itemPutCost < 0 || itemPutCost > 100000000) return json(res, 400, { error: 'Invalid cost price.' });
        existing.cost_price = itemPutCost;
      }
if (body.is_visible_to_customers !== undefined) existing.is_visible_to_customers = body.is_visible_to_customers ? 1 : 0;
if (body.is_visible_to_customers !== undefined) db.prepare('UPDATE menu_items SET is_visible_to_customers = ? WHERE id = ?').run(body.is_visible_to_customers ? 1 : 0, itemId);
if (body.unit !== undefined) db.prepare('UPDATE menu_items SET unit = ? WHERE id = ?').run(['kg','gram','litre','ml','pcs'].indexOf(String(body.unit)) > -1 ? String(body.unit) : '', itemId);
if (body.options !== undefined) { var optClean = cleanOptions(body.options); db.prepare('UPDATE menu_items SET options_json = ? WHERE id = ?').run(optClean, itemId); if (typeof existing !== 'undefined' && existing) existing.options_json = optClean; }
db.prepare('UPDATE menu_items SET name=?, description=?, price=?, category_id=?, image_url=?, is_available=?, barcode=?, stock_qty=?, cost_price=? WHERE id=?')
        .run(existing.name, existing.description, existing.price, existing.category_id, existing.image_url, existing.is_available, existing.barcode || '', existing.stock_qty, existing.cost_price, itemId);
      return json(res, 200, { ok: true, item: existing });
    }

   if (urlPath.match(/^\/api\/ecosystem\/items\/[^/]+$/) && method === 'DELETE') {
      var delItemId = urlPath.split('/').pop();
      var delExisting = db.prepare('SELECT i.*, s.owner_id FROM menu_items i LEFT JOIN reg.stores s ON s.id = i.store_id WHERE i.id = ?').get(delItemId);
      if (!delExisting) return json(res, 404, { error: 'Item not found.' });
      if (requireStoreOwner(res, user, delExisting)) return;
      db.prepare('DELETE FROM menu_items WHERE id = ?').run(delItemId);
      return json(res, 200, { ok: true });
    }
    
    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/items$/) && method === 'GET') {
      var itemsStoreId = urlPath.split('/')[4];
      var itemsStore = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(itemsStoreId);
      if (!itemsStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, itemsStore)) return;
      var itemRows = db.prepare('SELECT i.*, c.name as category_name FROM menu_items i LEFT JOIN menu_categories c ON c.id = i.category_id WHERE i.store_id = ? ORDER BY i.sort_order').all(itemsStoreId);
      return json(res, 200, { ok: true, items: itemRows });
    }

    // ============ ORDERS ============
      if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/orders$/) && method === 'POST') {
  var storeId = urlPath.split('/')[4];
  var store = switchToStoreOwner(storeId);
  if (!store) return json(res, 404, { error: 'Store not found.' });
  if (!store.ordering_enabled) return json(res, 403, { error: 'Online ordering is disabled.' });
  if (!body.items || !body.items.length) return json(res, 400, { error: 'Order must have at least one item.' });
var orderId = 'ord_' + generateId();

  var isOrderOwner = canManageStore(user, store);
  if (body.items.length > 50) return json(res, 400, { error: 'Too many items.' });
var menuPriceMap = Object.create(null);
  var menuCostMap = Object.create(null);
try { db.prepare('SELECT id, cost_price FROM menu_items WHERE store_id = ?').all(storeId).forEach(function(r) { menuCostMap[String(r.id)] = Number(r.cost_price) || 0; }); } catch(e) {}
try {
var autoStmt = db.prepare('SELECT * FROM production_recipes WHERE store_id = ? AND output_item_id = ? ORDER BY created_at DESC LIMIT 1');
var autoCost = Object.create(null);
body.items.forEach(function(it) {
var aid = String((it && it.menu_item_id) || '').slice(0, 60);
var row = autoStmt.get(storeId, aid);
if (!row) return;
var sum = 0, steps = 0, broken = false;
(function walk(list, mult, seen) {
list.forEach(function(g) {
if (++steps > 2000) { broken = true; return; }
var gid = String(g.item_id);
var need = Number(g.qty) * mult;
if (!isFinite(need) || need <= 0) return;
var sub = (seen.length < 6 && seen.indexOf(gid) === -1) ? autoStmt.get(storeId, gid) : null;
var subList = sub ? safeJson(sub.ingredients_json, []) : [];
if (subList.length) walk(subList, need / (Number(sub.yield_qty) || 1), seen.concat(gid));
else if (gid !== aid) { if (menuCostMap[gid] === undefined) broken = true; else sum += menuCostMap[gid] * need; }
});
})(safeJson(row.ingredients_json, []), 1 / (Number(row.yield_qty) || 1), [aid]);
if (!broken && sum > 0) autoCost[aid] = Number(sum.toFixed(4));
});
Object.keys(autoCost).forEach(function(k) { menuCostMap[k] = autoCost[k]; });
} catch (autoErr) { console.error('Recipe cost calculation failed:', autoErr.message); }
  try { db.prepare('SELECT id, price FROM menu_items WHERE store_id = ?').all(storeId).forEach(function(r) { menuPriceMap[String(r.id)] = Number(r.price) || 0; }); } catch(e) {}
  var subtotal = 0;
var optMap = Object.create(null);
db.prepare('SELECT id, name, options_json FROM menu_items WHERE store_id = ?').all(storeId).forEach(function(r) { optMap[String(r.id)] = { name: r.name, groups: r.options_json ? safeJson(r.options_json, []) : [] }; });
for (var oi = 0; oi < body.items.length; oi++) {
    var oItem = body.items[oi] || {};
    var oQty = Math.floor(Number(oItem.qty || 1));
    if (!isFinite(oQty) || oQty < 1 || oQty > 99) return json(res, 400, { error: 'Invalid quantity.' });
    oItem.qty = oQty;
    var dbPrice = menuPriceMap[String(oItem.menu_item_id || '')];
    if (dbPrice === undefined) return json(res, 400, { error: 'One or more items are not available.' });
    subtotal += dbPrice * oQty;
    oItem.price = dbPrice;
    if (oItem.name !== undefined) oItem.name = String(oItem.name).slice(0, 120);
if (oItem.note !== undefined) oItem.note = String(oItem.note).slice(0, 300);
oItem._extra = [];
oItem._extraCost = 0;
var optInfo = optMap[String(oItem.menu_item_id || '')];
if (optInfo && optInfo.groups.length) {
var picked = Array.isArray(oItem.options) ? oItem.options.map(String) : [];
var labels = [], addPrice = 0, matched = 0, optErr = '';
optInfo.groups.forEach(function(g) {
var sel = (g.options || []).filter(function(o) { return picked.indexOf(o.id) > -1; });
if (g.single && sel.length !== 1) optErr = 'Please choose one: ' + g.name;
sel.forEach(function(o) {
matched++;
labels.push(o.name);
addPrice += Number(o.price) || 0;
if (o.ing_id && Number(o.ing_qty) > 0) {
oItem._extra.push({ item_id: o.ing_id, qty: Number(o.ing_qty) });
oItem._extraCost += (menuCostMap[o.ing_id] || 0) * Number(o.ing_qty);
}
});
});
if (!optErr && matched !== picked.length) optErr = 'Options have changed. Please reload the menu.';
if (optErr) return json(res, 400, { error: optErr });
subtotal += addPrice * oQty;
oItem.price = Number((dbPrice + addPrice).toFixed(4));
if (labels.length) oItem.name = String(optInfo.name).slice(0, 120) + ' (' + labels.join(', ') + ')';
}
  }
  var taxRate = Number(body.tax_rate || 0);
  if (!isFinite(taxRate) || taxRate < 0 || taxRate > 100) taxRate = 0;
  var discount = Number(body.discount || 0);
  var serviceAmount = Number(body.service_amount || 0);
  var tax = body.tax_amount !== undefined ? Number(body.tax_amount) : (subtotal * taxRate / 100);
  if (!isFinite(discount) || discount < 0) discount = 0;
  if (!isFinite(serviceAmount) || serviceAmount < 0) serviceAmount = 0;
  if (!isFinite(tax) || tax < 0) tax = 0;
if (!isOrderOwner) {
  discount = 0; tax = 0; serviceAmount = 0; taxRate = 0;
  var custSet = safeJson(store.settings_json, {});
  var custTaxPct = Number(custSet.taxRate);
  var custSvcPct = Number(custSet.serviceCharge);
  if (!isFinite(custTaxPct) || custTaxPct < 0 || custTaxPct > 100) custTaxPct = 0;
  if (!isFinite(custSvcPct) || custSvcPct < 0 || custSvcPct > 100) custSvcPct = 0;
  tax = Number((subtotal * custTaxPct / 100).toFixed(2));
  serviceAmount = Number((subtotal * custSvcPct / 100).toFixed(2));
}
  if (discount > subtotal) discount = subtotal;
  var combinedTax = tax + serviceAmount;
  var total = body.total !== undefined ? Number(body.total) : (subtotal - discount + combinedTax);
  if (!isFinite(total) || total < 0) total = (subtotal - discount + combinedTax);
  if (!isOrderOwner) { total = Number((subtotal + combinedTax).toFixed(2)); }
  var orderStatusVal = 'pending';
  var paymentStatusVal = 'unpaid';
  if (isOrderOwner) {
    var st = String(body.status || 'pending');
    if (st === 'pending' || st === 'preparing' || st === 'ready' || st === 'served' || st === 'completed' || st === 'cancelled') orderStatusVal = st;
    var ps = String(body.payment_status || 'unpaid');
    if (ps === 'unpaid' || ps === 'paid' || ps === 'partial') paymentStatusVal = ps;
  }
  var orderTypeVal = String(body.order_type || 'dine_in').slice(0, 20);
  var qrPayRaw = String(body.payment_method || '');
var qrPayTrx = /^(bKash|Nagad) [A-Z0-9]{6,20}$/.test(qrPayRaw);
var paymentMethodVal = isOrderOwner ? String(body.payment_method || 'cash').slice(0, 20) : (qrPayTrx ? qrPayRaw : 'Pay Later');
  var skipNotif = isOrderOwner ? Boolean(body.skip_notifications) : false;
var noteFinal = String(body.note || '');
if (!isOrderOwner && qrPayTrx && db.prepare("SELECT id FROM store_orders WHERE store_id = ? AND instr(note, ?) > 0 AND status NOT IN ('void','cancelled') LIMIT 1").get(storeId, '[' + qrPayRaw + ']')) return json(res, 409, { error: 'This TrxID was already used.' });
if (!isOrderOwner && qrPayTrx) noteFinal = '[' + qrPayRaw + '] ' + noteFinal;
if (body.tip && isFinite(Number(body.tip)) && Number(body.tip) > 0 && Number(body.tip) <= 100000000) noteFinal = '[tip:' + Number(body.tip).toFixed(2) + '] ' + noteFinal;
  if (serviceAmount > 0) noteFinal = '[service:' + serviceAmount.toFixed(2) + '] ' + noteFinal;
  var staffNameVal = String(body.staff_name || '');
  var customerNameVal = String(body.customer_name || '');

  db.prepare('INSERT INTO store_orders (id, store_id, table_number, customer_name, customer_phone, customer_email, staff_name, order_type, status, subtotal, tax, discount, total, note, payment_method, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
   .run(orderId, storeId, String(body.table_number || '').slice(0,20), String(customerNameVal || '').slice(0,80), String(body.customer_phone || '').slice(0,20), String(body.customer_email || '').slice(0,120), String(staffNameVal || '').slice(0,80), orderTypeVal, orderStatusVal, subtotal, combinedTax, discount, total, String(noteFinal || '').slice(0,500), paymentMethodVal, paymentStatusVal);

  var insertItem = db.prepare('INSERT INTO order_items (id, order_id, menu_item_id, name, price, qty, note) VALUES (?, ?, ?, ?, ?, ?, ?)');
  body.items.forEach(function(item) {
item._oid = 'oi_' + generateId();
insertItem.run(item._oid, orderId, String(item.menu_item_id || '').slice(0,60) || null, String(item.name || '').slice(0,120), Number(item.price || 0) || 0, Math.floor(Number(item.qty || 1)) || 1, String(item.note || '').slice(0,300));
  });

try {
    var tipCol = (isOrderOwner && isFinite(Number(body.tip)) && Number(body.tip) > 0 && Number(body.tip) <= 100000000) ? Number(body.tip) : 0;
    db.prepare('UPDATE store_orders SET tip = ?, service_amount = ? WHERE id = ?').run(tipCol, serviceAmount, orderId);
    var costUpd = db.prepare('UPDATE order_items SET cost_price = ? WHERE order_id = ? AND menu_item_id = ?');
    body.items.forEach(function(item) {
      var costItemId = String(item.menu_item_id || '').slice(0, 60);
db.prepare('UPDATE order_items SET cost_price = ? WHERE id = ?').run((menuCostMap[costItemId] || 0) + (item._extraCost || 0), item._oid);
    });
} catch (costErr) { console.error('Order tip/cost columns failed:', costErr.message); }
if (orderStatusVal !== 'cancelled') {
try {
var rcpOrdStmt = db.prepare('SELECT * FROM production_recipes WHERE store_id = ? AND output_item_id = ? ORDER BY created_at DESC LIMIT 1');
var rcpStockStmt = db.prepare('SELECT stock_qty FROM menu_items WHERE id = ? AND store_id = ?');
body.items.forEach(function(rcpIt) {
var rcpItemId = String(rcpIt.menu_item_id || '').slice(0, 60);
var rcpRow = rcpOrdStmt.get(storeId, rcpItemId);
if (!rcpRow && !(rcpIt._extra || []).length) return;
var rcpTotals = new Map();
var rcpSteps = 0;
(function rcpExpand(list, mult, seen) {
list.forEach(function(g) {
if (++rcpSteps > 2000) return;
var gid = String(g.item_id);
var need = Number(g.qty) * mult;
if (!isFinite(need) || need <= 0) return;
var sub = (seen.length < 6 && seen.indexOf(gid) === -1) ? rcpOrdStmt.get(storeId, gid) : null;
var subList = sub ? safeJson(sub.ingredients_json, []) : [];
if (subList.length) rcpExpand(subList, need / (Number(sub.yield_qty) || 1), seen.concat(gid));
else if (gid !== rcpItemId) rcpTotals.set(gid, (rcpTotals.get(gid) || 0) + need);
});
})((rcpRow ? safeJson(rcpRow.ingredients_json, []) : []).concat((rcpIt._extra || []).map(function(x) { return { item_id: x.item_id, qty: x.qty * (rcpRow ? (Number(rcpRow.yield_qty) || 1) : 1) }; })), Number(rcpIt.qty) / (rcpRow ? (Number(rcpRow.yield_qty) || 1) : 1), [rcpItemId]);
rcpTotals.forEach(function(rcpTotal, rcpIngId) {
var rcpUse = Number(rcpTotal.toFixed(4));
if (!isFinite(rcpUse) || rcpUse <= 0) return;
var rcpIngStock = rcpStockStmt.get(rcpIngId, storeId);
if (!rcpIngStock || Number(rcpIngStock.stock_qty) < 0) return;
adjustStock(storeId, rcpIngId, -rcpUse, 'recipe_consume', { refType: 'order', refId: orderId, createdBy: 'auto', allowNegative: true, reason: 'Recipe use (order ' + orderId.slice(-6).toUpperCase() + ')' });
});
});
} catch (rcpErr) { console.error('Recipe stock deduction failed:', rcpErr.message); }
try {
var posStockStmt = db.prepare('SELECT stock_qty FROM menu_items WHERE id = ? AND store_id = ?');
body.items.forEach(function(posIt) {
var posItemId = String(posIt.menu_item_id || '').slice(0, 60);
var posUse = Number(posIt.qty);
if (!posItemId || !isFinite(posUse) || posUse <= 0) return;
var posRow = posStockStmt.get(posItemId, storeId);
if (!posRow || Number(posRow.stock_qty) < 0) return;
adjustStock(storeId, posItemId, -posUse, 'pos_sale', { refType: 'order', refId: orderId, createdBy: 'auto', allowNegative: true, reason: 'POS sale (order ' + orderId.slice(-6).toUpperCase() + ')' });
});
} catch (posErr) { console.error('Item stock deduction failed:', posErr.message); }
}
  var order = db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId);
  order.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);

if (!skipNotif) {
    queueMessage(db, storeId, 'whatsapp', store.whatsapp_number || store.phone || '', 'New order #' + orderId.slice(-6).toUpperCase() + ' from ' + (order.customer_name || order.staff_name || 'Customer') + '.', 'order', orderId);
    if (body.customer_phone) queueMessage(db, storeId, 'whatsapp', body.customer_phone, 'Your order at ' + store.name + ' was received. Order #' + orderId.slice(-6).toUpperCase() + '.', 'order', orderId);
  }

  if (order.customer_email) {
    var orderItemsHtml = (order.items || []).map(function(it) {
      return '<tr><td style="padding:4px 0;">' + String(it.name || '').replace(/[&<>"']/g, function(c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]; }) + ' × ' + (it.qty || 1) + '</td><td style="padding:4px 0;text-align:right;">' + Number(it.price || 0).toFixed(2) + '</td></tr>';
    }).join('');
    sendConfirmationEmail(order.customer_email, 'Order Confirmed ✅ — ' + (store.name || 'Ocean SFT'), emailTemplates.orderConfirmationEmail(store.name, (order.customer_name || order.staff_name || 'Customer'), orderItemsHtml, Number(order.total || 0) + ' ' + (store.currency || ''), order.id));
  }
   return json(res, 201, { ok: true, order: order });
}

    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/orders$/) && method === 'GET') {
      var ordersStoreId = urlPath.split('/')[4];
      var ordersStore = switchToStoreOwner(ordersStoreId);
      if (!ordersStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, ordersStore)) return;
      var orderRows = db.prepare('SELECT * FROM store_orders WHERE store_id = ? ORDER BY created_at DESC').all(ordersStoreId);
      orderRows.forEach(function(orderRow) {
        orderRow.items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY rowid ASC').all(orderRow.id);
      });
      return json(res, 200, { ok: true, orders: orderRows });
    }

    // ============ BOOKINGS ============
if (urlPath.match(/^\/api\/ecosystem\/order-status\/[^/]+\/[^/]+$/) && method === 'GET') {
      var osParts = urlPath.split('/');
      var osStoreKey = String(osParts[4] || '');
      var osOrderId = String(osParts[5] || '');
      if (publicRateLimited(req, 'ordstatus:' + osOrderId, 1200, 60 * 60 * 1000)) return json(res, 429, { error: 'Too many requests. Please try again later.' });
      var osStore = null;
      var osRow = null;
      try {
        osStore = switchToStoreOwner(osStoreKey);
        if (osStore) osRow = db.prepare('SELECT status, accepted_at, prep_minutes FROM store_orders WHERE id = ? AND store_id = ?').get(osOrderId, osStore.id);
      } catch (osErr) { osRow = null; }
      if (!osRow) return json(res, 200, { ok: true, found: false });
      var osSince = null;
      if (osRow.accepted_at) {
        var osT = Date.parse(String(osRow.accepted_at).replace(' ', 'T') + 'Z');
        if (isFinite(osT)) osSince = Math.max(0, Math.floor((Date.now() - osT) / 1000));
      }
     var osPrep = 25;
      try {
        var osSet = safeJson(osStore.settings_json, {});
var osPm = Number(osRow.prep_minutes) > 0 ? Number(osRow.prep_minutes) : Number(osSet.prepMinutes);
        if (isFinite(osPm) && osPm >= 1 && osPm <= 240) osPrep = Math.round(osPm);
      } catch (osPrepErr) { osPrep = 25; }
      return json(res, 200, { ok: true, found: true, status: osRow.status, seconds_since_accept: osSince, prep_minutes: osPrep });
    }
    if (urlPath.match(/^\/api\/ecosystem\/orders\/[^/]+$/) && method === 'PATCH') {
      var ordPatchId = urlPath.split('/').pop();
      var ordPatchRow = scanOne('SELECT o.* FROM store_orders o WHERE o.id = ?', [ordPatchId]);
      if (!ordPatchRow) return json(res, 404, { error: 'Order not found.' });
      var ordPatchStore = getStore(ordPatchRow.store_id);
      if (requireStoreOwner(res, user, ordPatchStore)) return;
      switchToStoreOwner(ordPatchRow.store_id);
      var ordPatchPrev = ordPatchRow.status;
      var ordPatchStatus = ordPatchPrev;
      var ordPatchPay = ordPatchRow.payment_status;
      if (body.status !== undefined) {
        ordPatchStatus = String(body.status).trim().toLowerCase();
        if (['pending', 'confirmed', 'preparing', 'ready', 'served', 'completed', 'cancelled', 'void'].indexOf(ordPatchStatus) === -1) return json(res, 400, { error: 'Invalid status.' });
      }
      if (body.payment_status !== undefined) {
        ordPatchPay = String(body.payment_status).trim().toLowerCase();
        if (['unpaid', 'paid', 'partial'].indexOf(ordPatchPay) === -1) return json(res, 400, { error: 'Invalid payment status.' });
      }
      if (ordPatchPrev === 'void' && ordPatchStatus !== 'void') return json(res, 409, { error: 'Order is already void.' });
      db.prepare('UPDATE store_orders SET status=?, payment_status=?, updated_at=datetime(\'now\') WHERE id=?').run(ordPatchStatus, ordPatchPay, ordPatchId);
ordPatchRow.status = ordPatchStatus;
      if (ordPatchStatus !== ordPatchPrev && ['pending', 'cancelled', 'void'].indexOf(ordPatchStatus) === -1) {
        try { db.prepare("UPDATE store_orders SET accepted_at = datetime('now') WHERE id = ? AND (accepted_at IS NULL OR accepted_at = '')").run(ordPatchId); } catch (acErr) { console.error('accepted_at set failed:', acErr.message); }
      }
   ordPatchRow.payment_status = ordPatchPay;
var ordPatchMethod = String(body.payment_method || '').trim().slice(0, 30);
if (ordPatchMethod) { db.prepare('UPDATE store_orders SET payment_method = ? WHERE id = ?').run(ordPatchMethod, ordPatchId); ordPatchRow.payment_method = ordPatchMethod; }
var ordPatchPrep = Math.round(Number(body.prep_minutes));
if (ordPatchPrep >= 1 && ordPatchPrep <= 240) db.prepare('UPDATE store_orders SET prep_minutes = ? WHERE id = ?').run(ordPatchPrep, ordPatchId);
if (ordPatchStatus === 'void' && ordPatchPrev !== 'void') {
try {
var rsStoreId = ordPatchRow.store_id;
var rsDone = db.prepare('SELECT id FROM inventory_history WHERE store_id = ? AND ref_type = ? AND ref_id = ? AND change_type = ? LIMIT 1').get(rsStoreId, 'order', ordPatchId, 'recipe_restore');
if (!rsDone) {
var rsRows = db.prepare('SELECT item_id, SUM(qty_before - qty_after) AS used FROM inventory_history WHERE store_id = ? AND ref_type = ? AND ref_id = ? AND change_type = ? GROUP BY item_id').all(rsStoreId, 'order', ordPatchId, 'recipe_consume');
var rsStockStmt = db.prepare('SELECT stock_qty FROM menu_items WHERE id = ? AND store_id = ?');
rsRows.forEach(function(rsRow) {
var rsUsed = Number(rsRow.used);
if (!isFinite(rsUsed) || rsUsed <= 0) return;
var rsStock = rsStockStmt.get(String(rsRow.item_id), rsStoreId);
if (!rsStock || Number(rsStock.stock_qty) < 0) return;
adjustStock(rsStoreId, String(rsRow.item_id), Number(rsUsed.toFixed(4)), 'recipe_restore', { refType: 'order', refId: ordPatchId, createdBy: 'auto', reason: 'Recipe restore (void ' + ordPatchId.slice(-6).toUpperCase() + ')' });
});
}
} catch (rsErr) { console.error('Recipe stock restore failed:', rsErr.message); }
try {
var psStoreId = ordPatchRow.store_id;
var psDone = db.prepare('SELECT id FROM inventory_history WHERE store_id = ? AND ref_type = ? AND ref_id = ? AND change_type = ? LIMIT 1').get(psStoreId, 'order', ordPatchId, 'pos_restore');
if (!psDone) {
var psRows = db.prepare('SELECT item_id, SUM(qty_before - qty_after) AS used FROM inventory_history WHERE store_id = ? AND ref_type = ? AND ref_id = ? AND change_type = ? GROUP BY item_id').all(psStoreId, 'order', ordPatchId, 'pos_sale');
var psStockStmt = db.prepare('SELECT stock_qty FROM menu_items WHERE id = ? AND store_id = ?');
psRows.forEach(function(psRow) {
var psUsed = Number(psRow.used);
if (!isFinite(psUsed) || psUsed <= 0) return;
var psStock = psStockStmt.get(String(psRow.item_id), psStoreId);
if (!psStock || Number(psStock.stock_qty) < 0) return;
adjustStock(psStoreId, String(psRow.item_id), Number(psUsed.toFixed(4)), 'pos_restore', { refType: 'order', refId: ordPatchId, createdBy: 'auto', reason: 'Order void restore (order ' + ordPatchId.slice(-6).toUpperCase() + ')' });
});
}
} catch (psErr) { console.error('Item stock restore failed:', psErr.message); }
}
      if (ordPatchRow.customer_phone && ordPatchStatus !== 'void' && ordPatchStatus !== ordPatchPrev) queueMessage(db, ordPatchRow.store_id, 'whatsapp', ordPatchRow.customer_phone, 'Your order at ' + (ordPatchStore && ordPatchStore.name) + ' is now ' + ordPatchStatus + '.', 'order', ordPatchId);
      ordPatchRow.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(ordPatchId);
      return json(res, 200, { ok: true, order: ordPatchRow });
    }
    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/bookings$/) && method === 'POST') {
      var storeId = urlPath.split('/')[4];
      var store = switchToStoreOwner(storeId);
      if (!store) return json(res, 404, { error: 'Store not found.' });
      if (!store.booking_enabled) return json(res, 403, { error: 'Bookings are disabled.' });
if (!body.customer_name || !body.booking_date || !body.booking_time) return json(res, 400, { error: 'Name, date, and time are required.' });
      if (!canManageStore(user, store) && publicRateLimited(req, 'booking:' + storeId, 10, 60 * 60 * 1000)) return json(res, 429, { error: 'Too many booking requests. Please try again later.' });
      body.customer_name = String(body.customer_name).slice(0, 100);
      body.note = String(body.note || '').slice(0, 500);
      var bookingId = 'book_' + generateId();
      db.prepare('INSERT INTO store_bookings (id, store_id, customer_name, customer_phone, customer_email, service_name, booking_date, booking_time, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
       .run(bookingId, storeId, body.customer_name, String(body.customer_phone || '').slice(0, 40), String(body.customer_email || '').trim().slice(0, 120), String(body.service_name || '').slice(0, 200), String(body.booking_date).slice(0, 20), String(body.booking_time).slice(0, 20), body.note || '');
      var booking = db.prepare('SELECT * FROM store_bookings WHERE id = ?').get(bookingId);
      // Send the customer a branded booking confirmation (non-blocking)
      if (booking.customer_email) {
        try { sendEmail(booking.customer_email, 'Booking Confirmed - ' + (store.name || 'Ocean SFT'), emailTemplates.bookingConfirmationEmail(store.name, booking.customer_name, booking.service_name || '', booking.booking_date, booking.booking_time)).catch(function(){}); } catch(e){}
      }
      queueMessage(db, storeId, 'whatsapp', store.whatsapp_number || store.phone || '', 'New booking request from ' + booking.customer_name + ' on ' + booking.booking_date + ' at ' + booking.booking_time + '.', 'booking', bookingId);
      if (booking.customer_phone) queueMessage(db, storeId, 'whatsapp', booking.customer_phone, 'Your booking request at ' + store.name + ' was received for ' + booking.booking_date + ' at ' + booking.booking_time + '.', 'booking', bookingId);
      return json(res, 201, { ok: true, booking: booking });
    }

    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/bookings$/) && method === 'GET') {
      var storeId = urlPath.split('/')[4];
      var store = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(storeId);
      if (!store) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, store)) return;
      var bookings = db.prepare('SELECT * FROM store_bookings WHERE store_id = ? ORDER BY booking_date DESC, booking_time DESC').all(storeId);
      return json(res, 200, { ok: true, bookings: bookings });
    }

    if (urlPath.match(/^\/api\/ecosystem\/bookings\/[^/]+$/) && method === 'PATCH') {
      var bookingId = urlPath.split('/').pop();
      var booking = scanOne('SELECT b.* FROM store_bookings b WHERE b.id = ?', [bookingId]);
      if (!booking) return json(res, 404, { error: 'Booking not found.' });
      var bookingStore = getStore(booking.store_id);
      if (requireStoreOwner(res, user, bookingStore)) return;
      switchToStoreOwner(booking.store_id);
var status = String(body.status || booking.status || '').trim();
      if (!/^[A-Za-z_ -]{1,30}$/.test(status)) return json(res, 400, { error: 'Invalid status.' });
      db.prepare('UPDATE store_bookings SET status=?, updated_at=datetime(\'now\') WHERE id=?').run(status, bookingId);
      booking.status = status;
      if (booking.customer_phone) queueMessage(db, booking.store_id, 'whatsapp', booking.customer_phone, 'Your booking at ' + (bookingStore && bookingStore.name) + ' is now ' + status + '.', 'booking', bookingId);
      return json(res, 200, { ok: true, booking: booking });
    }

    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/messages$/) && method === 'GET') {
      var storeId = urlPath.split('/')[4];
      var store = db.prepare('SELECT * FROM reg.stores WHERE id = ?').get(storeId);
      if (!store) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, store)) return;
      var messages = db.prepare('SELECT * FROM customer_messages WHERE store_id = ? ORDER BY created_at DESC LIMIT 100').all(storeId);
      return json(res, 200, { ok: true, messages: messages });
    }

    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/ai-chat$/) && method === 'POST') {
      var storeId = urlPath.split('/')[4];
      var store = normalizeStore(getStore(storeId));
      if (!store) return json(res, 404, { error: 'Store not found.' });
if (publicRateLimited(req, 'aichat:' + storeId, 30, 60 * 60 * 1000)) return json(res, 429, { error: 'Too many requests. Please try again later.' });
var text = String(body.message || '').slice(0, 1000).toLowerCase();
      var reply = 'Thanks for contacting ' + store.name + '. ';
      if (text.indexOf('book') >= 0 || text.indexOf('appointment') >= 0 || text.indexOf('schedule') >= 0) {
        reply += store.booking_enabled ? 'You can request a booking from the booking form on this page.' : 'Bookings are currently disabled.';
      } else if (text.indexOf('time') >= 0 || text.indexOf('open') >= 0 || text.indexOf('hour') >= 0) {
        reply += store.opening_hours ? 'Opening hours: ' + store.opening_hours + '.' : 'Please contact the business for current opening hours.';
      } else if (text.indexOf('whatsapp') >= 0 || text.indexOf('call') >= 0 || text.indexOf('phone') >= 0) {
        reply += 'You can contact them at ' + (store.whatsapp_number || store.phone || 'the listed phone number') + '.';
      } else {
        reply += 'I can help with services, menu, hours, bookings, orders, and contact details.';
      }
      return json(res, 200, { ok: true, reply: reply });
    }

    // ============ REVIEWS ============
    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/reviews$/) && method === 'GET') {
      var storeId = urlPath.split('/')[4];
      if (!getStore(storeId)) return json(res, 404, { error: 'Store not found.' });
      switchToStoreOwner(storeId);
      var reviews = [];
try { reviews = db.prepare('SELECT * FROM store_reviews WHERE store_id = ? AND is_approved = 1 ORDER BY created_at DESC').all(storeId); } catch(e){}
           var revStoreRow = getStore(storeId);
      if (!canManageStore(user, revStoreRow)) reviews.forEach(function(r) { delete r.customer_email; });
return json(res, 200, { ok: true, reviews: reviews });
}
    if (urlPath.match(/^\/api\/ecosystem\/stores\/[^/]+\/reviews$/) && method === 'POST') {
      var storeId = urlPath.split('/')[4];
      if (!getStore(storeId)) return json(res, 404, { error: 'Store not found.' });
var ratingN = Math.round(Number(body.rating));
      if (!ratingN || ratingN < 1 || ratingN > 5) return json(res, 400, { error: 'Rating must be between 1 and 5.' });
      if (publicRateLimited(req, 'review:' + storeId, 5, 60 * 60 * 1000)) return json(res, 429, { error: 'Too many reviews. Please try again later.' });
      body.rating = ratingN;
      body.customer_name = String(body.customer_name || '').slice(0, 80);
      body.customer_email = String(body.customer_email || '').slice(0, 120);
      body.comment = String(body.comment || '').slice(0, 1000);
      switchToStoreOwner(storeId);
      var reviewId = 'rev_' + generateId();
      db.prepare('INSERT INTO store_reviews (id, store_id, customer_name, customer_email, rating, comment, is_approved) VALUES (?, ?, ?, ?, ?, ?, 1)').run(reviewId, storeId, body.customer_name || 'Anonymous', body.customer_email || '', body.rating, body.comment || '');
      var review = db.prepare('SELECT * FROM store_reviews WHERE id = ?').get(reviewId);
      return json(res, 201, { ok: true, review: review });
    }

    if (urlPath.match(/^\/api\/ecosystem\/reviews\/[^/]+\/reply$/) && method === 'POST') {
      var reviewId = urlPath.split('/')[3];
      var review = scanOne('SELECT * FROM store_reviews WHERE id = ?', [reviewId]);
      if (!review) return json(res, 404, { error: 'Review not found.' });
      var rStore = getStore(review.store_id);
      if (requireStoreOwner(res, user, rStore)) return;
      switchToStoreOwner(review.store_id);
db.prepare('UPDATE store_reviews SET reply = ? WHERE id = ?').run(String(body.reply || '').slice(0, 1000), reviewId);
      return json(res, 200, { ok: true });
    }

    // ============ GYM MEMBERS & CHECK-INS ============
    function haversineM(lat1, lng1, lat2, lng2) {
      var R = 6371000;
      var dLat = (lat2 - lat1) * Math.PI / 180;
      var dLng = (lng2 - lng1) * Math.PI / 180;
      var a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng/2) * Math.sin(dLng/2);
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    }

    function validMember(row, today) {
      if (!row) return false;
      if (row.status === 'Frozen') return false;
      if (row.expiry && String(row.expiry) < today) return false;
      return true;
    }

    // Admin: sync gym members (upsert by store_id + email)
    if (urlPath === '/api/ecosystem/gym/members/sync' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var syncStore = findGymStore(body.store_id);
      if (!syncStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, syncStore)) return;
      switchToStoreOwner(syncStore.id);
      var members = Array.isArray(body.members) ? body.members.slice(0, 2000) : [];
      var upsert = db.prepare('INSERT INTO gym_members (id, store_id, email, name, phone, plan, price, expiry, status, joined, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\')) ON CONFLICT(store_id, email) DO UPDATE SET name=excluded.name, phone=excluded.phone, plan=excluded.plan, price=excluded.price, expiry=excluded.expiry, status=excluded.status, joined=excluded.joined, updated_at=datetime(\'now\')');
      var count = 0;
      members.forEach(function(m) {
        var email = String(m.email || '').trim().toLowerCase();
        if (!email) return;
upsert.run('gm_' + generateId(), syncStore.id, email.slice(0, 200), String(m.name || '').slice(0, 200), String(m.phone || '').slice(0, 40), String(m.plan || 'Basic').slice(0, 120), Math.min(100000000, Math.max(0, Number(m.price) || 0)), String(m.expiry || '').slice(0, 20), String(m.status || 'Active').slice(0, 30), String(m.joined || '').slice(0, 20));
        count++;
      });
      return json(res, 200, { ok: true, store_id: syncStore.id, synced: count, members: db.prepare('SELECT * FROM gym_members WHERE store_id = ?').all(syncStore.id) });
    }

    // Admin: list members for a store
    if (urlPath === '/api/ecosystem/gym/members' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var mStore = findGymStore(new URL(req.url, 'http://localhost').searchParams.get('store_id') || '');
      if (!mStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, mStore)) return;
      switchToStoreOwner(mStore.id);
      return json(res, 200, { ok: true, store_id: mStore.id, members: db.prepare('SELECT * FROM gym_members WHERE store_id = ?').all(mStore.id) });
    }

    // Member: get my gym pass (by session email)
    if (urlPath === '/api/ecosystem/gym/pass' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var passEmail = (user.isAdmin && new URL(req.url, 'http://localhost').searchParams.get('email')) || '';
      if (!passEmail) passEmail = user.email || '';
      passEmail = String(passEmail).trim().toLowerCase();
      var rows = scanRows('SELECT gm.* FROM gym_members gm WHERE gm.email = ?', [passEmail]);
      rows.forEach(function(r) { var s = getStore(r.store_id); r.store_name = s && s.name; r.store_address = s && s.address; r.store_lat = s && s.lat; r.store_lng = s && s.lng; });
      var today = new Date().toISOString().slice(0, 10);
      var passes = rows.map(function(r) {
        return { email: r.email, name: r.name, phone: r.phone, plan: r.plan, price: r.price, expiry: r.expiry, status: r.status, joined: r.joined, active: validMember(r, today), store_id: r.store_id, store_name: r.store_name, store_address: r.store_address, store_lat: r.store_lat, store_lng: r.store_lng };
      });
      return json(res, 200, { ok: true, email: passEmail, passes: passes });
    }

    // Member: hybrid auto check-in (app opens near gym -> records entry)
    if (urlPath === '/api/ecosystem/gym/checkin' && method === 'POST') {
      if (requireLogin(res, user)) return;
var checkinEmail = actingEmail(body.email, body.store_id ? getStore(body.store_id) : null);
      var lat = Number(body.lat || 0);
      var lng = Number(body.lng || 0);
      if (isNaN(lat) || isNaN(lng) || (!lat && !lng)) return json(res, 400, { error: 'lat and lng required.' });
      var today = new Date().toISOString().slice(0, 10);
      var store = body.store_id ? getStore(body.store_id) : null;
      var memberRows;
      if (store) {
        switchToStoreOwner(store.id);
        memberRows = db.prepare('SELECT * FROM gym_members WHERE store_id = ? AND email = ?').all(store.id, checkinEmail);
      } else {
        memberRows = scanRows('SELECT gm.*, s.lat as store_lat, s.lng as store_lng, s.name as store_name, s.id as sid FROM gym_members gm LEFT JOIN reg.stores s ON s.id = gm.store_id WHERE gm.email = ?', [checkinEmail]);
      }
      var eligible = memberRows.filter(function(m) {
        if (!validMember(m, today)) return false;
        var s = store || { lat: m.store_lat, lng: m.store_lng, id: m.sid };
        if (!s || !s.lat || !s.lng) return false;
        var dist = haversineM(lat, lng, s.lat, s.lng);
        return dist <= 200;
      });
      if (!eligible.length) {
        return json(res, 200, { ok: true, checkedIn: false, reason: 'not_near_gym', message: 'You are not within the gym zone.' });
      }
      var pick = eligible[0];
      var pickStore = store || { id: pick.sid, lat: pick.store_lat, lng: pick.store_lng };
      if (!store) switchToStoreOwner(pickStore.id);
      var dist = haversineM(lat, lng, pickStore.lat, pickStore.lng);
      var dup = db.prepare('SELECT * FROM gym_checkins WHERE store_id = ? AND member_email = ? AND date = ?').get(pickStore.id, checkinEmail, today);
      if (dup) {
        return json(res, 200, { ok: true, checkedIn: true, already: true, id: dup.id, time: dup.time, distance: Math.round(dup.distance) });
      }
      var checkinId = 'gci_' + generateId();
      var time = new Date().toTimeString().slice(0, 5);
      db.prepare('INSERT INTO gym_checkins (id, store_id, member_email, member_name, date, time, lat, lng, distance, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(checkinId, pickStore.id, checkinEmail, pick.name, today, time, lat, lng,Math.round(dist), String(body.source || 'app').slice(0, 30));
      return json(res, 201, { ok: true, checkedIn: true, already: false, id: checkinId, time: time, distance: Math.round(dist) });
    }

    // Member: my check-in history
    if (urlPath === '/api/ecosystem/gym/checkins/mine' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var mineEmail = (user.isAdmin && new URL(req.url, 'http://localhost').searchParams.get('email')) || user.email || '';
      var mineRows = scanRows('SELECT c.* FROM gym_checkins c WHERE c.member_email = ? ORDER BY c.created_at DESC', [String(mineEmail).trim().toLowerCase()]);
      mineRows.forEach(function(c) { c.store_name = (getStore(c.store_id) || {}).name || ''; });
      return json(res, 200, { ok: true, email: mineEmail, checkins: mineRows });
    }

    // Admin: list check-ins for a store
    if (urlPath === '/api/ecosystem/gym/checkins' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var chkStore = findGymStore(new URL(req.url, 'http://localhost').searchParams.get('store_id') || '');
      if (!chkStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, chkStore)) return;
      switchToStoreOwner(chkStore.id);
      var checkins = db.prepare('SELECT * FROM gym_checkins WHERE store_id = ? ORDER BY created_at DESC').all(chkStore.id);
      return json(res, 200, { ok: true, store_id: chkStore.id, checkins: checkins });
    }

    // Member: live presence heartbeat
    if (urlPath === '/api/ecosystem/gym/presence' && method === 'POST') {
      if (requireLogin(res, user)) return;
var pEmail = actingEmail(body.email, body.store_id ? getStore(body.store_id) : null);
      var plat = Number(body.lat || 0);
      var plng = Number(body.lng || 0);
      var pDevice = String(body.device_id || '').slice(0, 80);
      if (isNaN(plat) || isNaN(plng) || (!plat && !plng)) return json(res, 400, { error: 'lat and lng required.' });
      var nowIso = new Date().toISOString();
      var pStore = body.store_id ? getStore(body.store_id) : null;
      var pMemberRows;
      if (pStore) {
        switchToStoreOwner(pStore.id);
        pMemberRows = db.prepare('SELECT * FROM gym_members WHERE store_id = ? AND email = ?').all(pStore.id, pEmail);
      } else {
        pMemberRows = scanRows('SELECT gm.*, s.lat as store_lat, s.lng as store_lng, s.name as store_name, s.id as sid FROM gym_members gm LEFT JOIN reg.stores s ON s.id = gm.store_id WHERE gm.email = ?', [pEmail]);
      }
      var today = new Date().toISOString().slice(0, 10);
      var near = pMemberRows.filter(function(m) {
        if (!validMember(m, today)) return false;
        var s = pStore || { lat: m.store_lat, lng: m.store_lng, id: m.sid };
        if (!s || !s.lat || !s.lng) return false;
        return haversineM(plat, plng, s.lat, s.lng) <= 200;
      });
      if (!near.length) {
        return json(res, 200, { ok: true, present: false, reason: 'not_near_gym', message: 'You are not within the gym zone.' });
      }
      var pick = near[0];
      var pickStore = pStore || { id: pick.sid, lat: pick.store_lat, lng: pick.store_lng };
      if (!pStore) switchToStoreOwner(pickStore.id);
      var pDist = haversineM(plat, plng, pickStore.lat, pickStore.lng);
      var existing = db.prepare('SELECT * FROM gym_presence WHERE store_id = ? AND member_email = ?').get(pickStore.id, pEmail);
      var enteredAt;
      if (existing) {
        db.prepare('UPDATE gym_presence SET last_seen = ?, lat = ?, lng = ?, distance = ?, member_name = ?, device_id = ? WHERE id = ?')
          .run(nowIso, plat, plng, Math.round(pDist), pick.name || '', pDevice, existing.id);
        enteredAt = existing.entered_at;
      } else {
        enteredAt = nowIso;
        db.prepare('INSERT INTO gym_presence (id, store_id, member_email, member_name, entered_at, last_seen, lat, lng, distance, device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run('gpres_' + generateId(), pickStore.id, pEmail, pick.name || '', nowIso, nowIso, plat, plng, Math.round(pDist), pDevice);
      }
      return json(res, 200, { ok: true, present: true, store_id: pickStore.id, entered_at: enteredAt, last_seen: nowIso, distance: Math.round(pDist) });
    }

    // Member: leave the gym
    if (urlPath === '/api/ecosystem/gym/presence/leave' && method === 'POST') {
      if (requireLogin(res, user)) return;
var lEmail = actingEmail(body.email, body.store_id ? getStore(body.store_id) : null);
if (!body.store_id) return json(res, 400, { error: 'store_id is required.' });
var lStore = getStore(body.store_id);
      if (lStore) switchToStoreOwner(lStore.id);
      if (body.store_id) {
        db.prepare('DELETE FROM gym_presence WHERE store_id = ? AND member_email = ?').run(body.store_id, lEmail);
      } else {
        db.prepare('DELETE FROM gym_presence WHERE member_email = ?').run(lEmail);
      }
      return json(res, 200, { ok: true, present: false });
    }

    // Admin: live list of members currently in the gym
    if (urlPath === '/api/ecosystem/gym/presence' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var lvStore = findGymStore(new URL(req.url, 'http://localhost').searchParams.get('store_id') || '');
      if (!lvStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, lvStore)) return;
      switchToStoreOwner(lvStore.id);
      var staleMs = Number(new URL(req.url, 'http://localhost').searchParams.get('within') || 120) * 1000;
      var cutoff = new Date(Date.now() - staleMs).toISOString();
      var rows = db.prepare('SELECT * FROM gym_presence WHERE store_id = ? AND last_seen >= ? ORDER BY entered_at ASC').all(lvStore.id, cutoff);
      var now = Date.now();
      var present = rows.map(function(r) {
        return {
          email: r.member_email,
          name: r.member_name,
          entered_at: r.entered_at,
          last_seen: r.last_seen,
          distance: Math.round(r.distance || 0),
          device_id: r.device_id || '',
          elapsed_s: Math.max(0, Math.round((now - new Date(r.entered_at).getTime()) / 1000))
        };
      });
      return json(res, 200, { ok: true, store_id: lvStore.id, count: present.length, present: present });
    }

    // ============ GYM INSTRUCTIONS ============
    if (urlPath === '/api/ecosystem/gym/instructions' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var insStore = findGymStore(body.store_id);
      if (!insStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, insStore)) return;
      switchToStoreOwner(insStore.id);
      var insTitle = String(body.title || '').slice(0, 200);
      var insMsg = String(body.message || '').slice(0, 2000);
      var insTarget = String(body.target || 'all').toLowerCase() === 'member' ? 'member' : 'all';
      var insEmail = String(body.member_email || '').trim().toLowerCase();
      if (insTarget === 'member' && !insEmail) return json(res, 400, { error: 'Member email required for a personal instruction.' });
      if (!insMsg) return json(res, 400, { error: 'Instruction message is required.' });
      if (insTarget === 'member') {
        var exists = db.prepare('SELECT id FROM gym_members WHERE store_id = ? AND email = ?').get(insStore.id, insEmail);
        if (!exists) return json(res, 404, { error: 'Member not found in this gym.' });
      }
      var insId = 'gins_' + generateId();
      db.prepare('INSERT INTO gym_instructions (id, store_id, target, member_email, title, message, author_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
        .run(insId, insStore.id, insTarget, insTarget === 'member' ? insEmail : '', insTitle, insMsg, user.name || user.email || 'Gym Owner');
      return json(res, 201, { ok: true, id: insId });
    }

    if (urlPath === '/api/ecosystem/gym/instructions' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var insLStore = findGymStore(new URL(req.url, 'http://localhost').searchParams.get('store_id') || '');
      if (!insLStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, insLStore)) return;
      switchToStoreOwner(insLStore.id);
      var instructions = db.prepare('SELECT * FROM gym_instructions WHERE store_id = ? ORDER BY created_at DESC').all(insLStore.id);
      return json(res, 200, { ok: true, store_id: insLStore.id, instructions: instructions });
    }

    if (urlPath === '/api/ecosystem/gym/instructions' && method === 'DELETE') {
      if (requireLogin(res, user)) return;
      var insDStore = findGymStore(body.store_id);
      if (!insDStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, insDStore)) return;
      switchToStoreOwner(insDStore.id);
      var insDelId = String(body.id || '');
      var insRow = db.prepare('SELECT * FROM gym_instructions WHERE id = ? AND store_id = ?').get(insDelId, insDStore.id);
      if (!insRow) return json(res, 404, { error: 'Instruction not found.' });
      db.prepare('DELETE FROM gym_instructions WHERE id = ?').run(insDelId);
      return json(res, 200, { ok: true });
    }

    if (urlPath === '/api/ecosystem/gym/instructions/mine' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var mineEmail = String(user.email || '').trim().toLowerCase();
      var myRows = scanRows('SELECT * FROM gym_instructions WHERE member_email = ? ORDER BY created_at DESC', [mineEmail]);
var myGymStoreIds = scanRows('SELECT store_id FROM gym_members WHERE email = ?', [mineEmail]).map(function(r) { return r.store_id; });
      var broadcastRows = scanRows('SELECT * FROM gym_instructions WHERE target = ? ORDER BY created_at DESC', ['all']).filter(function(r) { return myGymStoreIds.indexOf(r.store_id) !== -1; });
      return json(res, 200, { ok: true, email: mineEmail, personal: myRows, broadcast: broadcastRows });
    }

    if (urlPath === '/api/ecosystem/gym/plans' && method === 'GET') {
      var plansStore = findGymStore(new URL(req.url, 'http://localhost').searchParams.get('store_id') || '');
      if (!plansStore) return json(res, 404, { error: 'Gym store not found.' });
      switchToStoreOwner(plansStore.id);
      var plans = [];
      try { plans = db.prepare('SELECT * FROM gym_plans WHERE store_id = ? ORDER BY price ASC').all(plansStore.id); } catch(e){}
      return json(res, 200, { ok: true, store_id: plansStore.id, plans: plans });
    }

    if (urlPath === '/api/ecosystem/gym/plans' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var saveStore = findGymStore(body.store_id);
      if (!saveStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, saveStore)) return;
      switchToStoreOwner(saveStore.id);
if (!Array.isArray(body.plans)) return json(res, 400, { error: 'plans array required.' });
      if (body.plans.length > 50) return json(res, 400, { error: 'Too many plans.' });
      db.prepare('DELETE FROM gym_plans WHERE store_id = ?').run(saveStore.id);
      var insPlan = db.prepare('INSERT INTO gym_plans (id, store_id, name, price, duration, duration_days, features, featured) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      body.plans.forEach(function(p) {
        var name = String(p.name || '').slice(0, 120);
        if (!name) return;
insPlan.run('gp_' + generateId(), saveStore.id, name, Math.min(100000000, Math.max(0, Number(p.price) || 0)), Math.min(3650, Math.max(1, Math.floor(Number(p.duration) || 30))), Math.min(3650, Math.max(1, Math.floor(Number(p.duration_days || p.duration) || 30))), JSON.stringify(Array.isArray(p.features) ? p.features.slice(0, 30) : []), p.featured ? 1 : 0);
      });
      return json(res, 200, { ok: true, store_id: saveStore.id, plans: db.prepare('SELECT * FROM gym_plans WHERE store_id = ? ORDER BY price ASC').all(saveStore.id) });
    }

    // ============ GYM CLASSES & BOOKINGS ============
function actingEmail(bodyEmail, store) {
      var own = String(user.email || '').trim().toLowerCase();
      var asked = String(bodyEmail || '').trim().toLowerCase();
      if (!asked || asked === own) return own;
      if (user.isAdmin || (store && canManageStore(user, store))) return asked;
      return own;
    }

    function ownerGymStore() {
      var sid = body.store_id || new URL(req.url, 'http://localhost').searchParams.get('store_id') || '';
      var s = findGymStore(sid);
      if (!s) return null;
      return s;
    }

    // Public class schedule (used by member booking + owner)
    if (urlPath === '/api/ecosystem/gym/classes' && method === 'GET') {
      var clsStore = findGymStore(new URL(req.url, 'http://localhost').searchParams.get('store_id') || '');
      if (!clsStore) return json(res, 404, { error: 'Gym store not found.' });
      switchToStoreOwner(clsStore.id);
      var classes = [];
      try { classes = db.prepare('SELECT * FROM gym_classes WHERE store_id = ? ORDER BY day, start_time').all(clsStore.id); } catch(e){}
      classes.forEach(function(c) {
        var b = 0, booked = 0;
        try { b = db.prepare('SELECT COUNT(*) as c FROM gym_class_bookings WHERE class_id = ? AND status = ?').get(c.id, 'booked').c; } catch(e){}
        if (user && user.email) {
          try { var me = db.prepare('SELECT status FROM gym_class_bookings WHERE class_id = ? AND member_email = ?').get(c.id, String(user.email).trim().toLowerCase()); booked = me && me.status === 'booked' ? 1 : 0; } catch(e){}
        }
        c.enrolled = b; c.my_booking = booked; c.full = b >= c.capacity;
      });
      return json(res, 200, { ok: true, store_id: clsStore.id, classes: classes });
    }

    // Member: my class bookings across all gyms
    if (urlPath === '/api/ecosystem/gym/classes/mine' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var myEmail = String(user.email || '').trim().toLowerCase();
      var myBookings = scanRows('SELECT b.* FROM gym_class_bookings b WHERE b.member_email = ? ORDER BY b.created_at DESC', [myEmail]);
      var classLookup = {};
      openOwnerDbs().forEach(function(od) {
        try { od.prepare('SELECT * FROM gym_classes').all().forEach(function(cl){ classLookup[cl.id] = cl; }); } catch(e){}
        try { od.close(); } catch(e){}
      });
      myBookings.forEach(function(r) {
        r.store_name = (getStore(r.store_id) || {}).name || '';
        var cl = classLookup[r.class_id];
        r.class_name = cl ? cl.name : '';
        r.day = cl ? cl.day : 0; r.start_time = cl ? cl.start_time : ''; r.end_time = cl ? cl.end_time : ''; r.trainer_name = cl ? cl.trainer_name : '';
      });
      return json(res, 200, { ok: true, email: myEmail, bookings: myBookings });
    }

    // Owner: create class
    if (urlPath === '/api/ecosystem/gym/classes' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var cStore = ownerGymStore();
      if (!cStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, cStore)) return;
      switchToStoreOwner(cStore.id);
      var cName = String(body.name || '').trim();
      if (!cName) return json(res, 400, { error: 'Class name required.' });
      var cId = 'gcl_' + generateId();
      db.prepare('INSERT INTO gym_classes (id, store_id, name, trainer_id, trainer_name, description, day, start_time, end_time, capacity, color, is_recurring, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(cId, cStore.id, cName.slice(0, 200), String(body.trainer_id || '').slice(0, 60), String(body.trainer_name || '').slice(0, 200), String(body.description || '').slice(0, 2000), Math.min(7, Math.max(0, Math.floor(Number(body.day) || 0))), String(body.start_time || '09:00').slice(0, 10), String(body.end_time || '10:00').slice(0, 10), Math.min(1000, Math.max(1, Math.floor(Number(body.capacity) || 20))), String(body.color || '#38bdf8').slice(0, 20), body.is_recurring === 0 ? 0 : 1, body.status === 'inactive' ? 'inactive' : 'active');
      return json(res, 201, { ok: true, id: cId, class: db.prepare('SELECT * FROM gym_classes WHERE id = ?').get(cId) });
    }

    // Owner: update class
    if (urlPath === '/api/ecosystem/gym/classes/update' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var cuStore = ownerGymStore();
      if (!cuStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, cuStore)) return;
      switchToStoreOwner(cuStore.id);
      var cuId = String(body.id || '');
      var cuRow = db.prepare('SELECT * FROM gym_classes WHERE id = ? AND store_id = ?').get(cuId, cuStore.id);
      if (!cuRow) return json(res, 404, { error: 'Class not found.' });
      db.prepare('UPDATE gym_classes SET name = ?, trainer_id = ?, trainer_name = ?, description = ?, day = ?, start_time = ?, end_time = ?, capacity = ?, color = ?, is_recurring = ?, status = ? WHERE id = ?')
.run(String(body.name || cuRow.name).trim().slice(0, 200) || cuRow.name, String(body.trainer_id || '').slice(0, 60), String(body.trainer_name || '').slice(0, 200), String(body.description || '').slice(0, 2000), Math.min(7, Math.max(0, Math.floor(Number(body.day != null ? body.day : cuRow.day) || 0))), String(body.start_time || cuRow.start_time).slice(0, 10), String(body.end_time || cuRow.end_time).slice(0, 10), Math.min(1000, Math.max(1, Math.floor(Number(body.capacity || cuRow.capacity) || 20))), String(body.color || cuRow.color).slice(0, 20), body.is_recurring === 0 ? 0 : 1, body.status === 'inactive' ? 'inactive' : 'active', cuId);
      return json(res, 200, { ok: true });
    }

    // Owner: delete class
    if (urlPath === '/api/ecosystem/gym/classes/delete' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var cdStore = ownerGymStore();
      if (!cdStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, cdStore)) return;
      switchToStoreOwner(cdStore.id);
      var cdId = String(body.id || '');
      var cdRow = db.prepare('SELECT * FROM gym_classes WHERE id = ? AND store_id = ?').get(cdId, cdStore.id);
      if (!cdRow) return json(res, 404, { error: 'Class not found.' });
      db.prepare('DELETE FROM gym_class_bookings WHERE class_id = ?').run(cdId);
      db.prepare('DELETE FROM gym_classes WHERE id = ?').run(cdId);
      return json(res, 200, { ok: true });
    }

    // Member: book a class (with waitlist when full)
    if (urlPath === '/api/ecosystem/gym/classes/book' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var bkStore = ownerGymStore();
      if (!bkStore) return json(res, 404, { error: 'Gym store not found.' });
      switchToStoreOwner(bkStore.id);
      var bkId = String(body.class_id || '');
      var bkClass = db.prepare('SELECT * FROM gym_classes WHERE id = ? AND store_id = ? AND status = ?').get(bkId, bkStore.id, 'active');
      if (!bkClass) return json(res, 404, { error: 'Class not found or inactive.' });
var bkEmail = actingEmail(body.email, bkStore);
      var bkMember = db.prepare('SELECT * FROM gym_members WHERE store_id = ? AND email = ?').get(bkStore.id, bkEmail);
      var today = new Date().toISOString().slice(0, 10);
      if (!bkMember || !validMember(bkMember, today)) return json(res, 403, { error: 'Only active gym members can book classes.' });
      var existing = db.prepare('SELECT * FROM gym_class_bookings WHERE class_id = ? AND member_email = ?').get(bkId, bkEmail);
      if (existing) {
        if (existing.status === 'cancelled') {
          var cap = db.prepare('SELECT COUNT(*) as c FROM gym_class_bookings WHERE class_id = ? AND status = ?').get(bkId, 'booked').c;
          db.prepare('UPDATE gym_class_bookings SET status = ?, attended = 0 WHERE id = ?').run(cap < bkClass.capacity ? 'booked' : 'waitlist', existing.id);
          return json(res, 200, { ok: true, status: cap < bkClass.capacity ? 'booked' : 'waitlist', already: true });
        }
        return json(res, 200, { ok: true, status: existing.status, already: true });
      }
      var enrolled = db.prepare('SELECT COUNT(*) as c FROM gym_class_bookings WHERE class_id = ? AND status = ?').get(bkId, 'booked').c;
      var newStatus = enrolled < bkClass.capacity ? 'booked' : 'waitlist';
      var bId = 'gbk_' + generateId();
      db.prepare('INSERT INTO gym_class_bookings (id, class_id, store_id, member_email, member_name, status) VALUES (?, ?, ?, ?, ?, ?)')
        .run(bId, bkId, bkStore.id, bkEmail, bkMember.name || bkEmail, newStatus);
      return json(res, 201, { ok: true, status: newStatus, id: bId, full: newStatus === 'waitlist' });
    }

    // Member: cancel booking
    if (urlPath === '/api/ecosystem/gym/classes/cancel' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var ccStore = ownerGymStore();
      if (!ccStore) return json(res, 404, { error: 'Gym store not found.' });
      switchToStoreOwner(ccStore.id);
      var ccId = String(body.class_id || '');
var ccEmail = actingEmail(body.email, ccStore);
      var ccRow = db.prepare('SELECT * FROM gym_class_bookings WHERE class_id = ? AND member_email = ?').get(ccId, ccEmail);
      if (!ccRow) return json(res, 404, { error: 'Booking not found.' });
      db.prepare('UPDATE gym_class_bookings SET status = ? WHERE id = ?').run('cancelled', ccRow.id);
      // promote a waitlisted member into the freed spot
      var wait = db.prepare('SELECT * FROM gym_class_bookings WHERE class_id = ? AND status = ? ORDER BY created_at LIMIT 1').get(ccId, 'waitlist');
      if (wait) db.prepare('UPDATE gym_class_bookings SET status = ? WHERE id = ?').run('booked', wait.id);
      return json(res, 200, { ok: true });
    }

    // ============ MEMBER PROFILE & BODY METRICS ============
    function findGymMemberById(dbx, id, storeId) {
      try {
        var gmRow = dbx.prepare('SELECT * FROM gym_members WHERE id = ?').get(id);
        if (!gmRow) return null;
        if (storeId && String(gmRow.store_id || '') !== String(storeId || '')) return null;
        return gmRow;
      } catch(e){ return null; }
    }

    // Owner: get member profile + latest metrics
    if (urlPath === '/api/ecosystem/gym/member-profile' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var pStore = ownerGymStore();
      if (!pStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, pStore)) return;
      switchToStoreOwner(pStore.id);
      var pMid = String(new URL(req.url, 'http://localhost').searchParams.get('member_id') || '');
var pMember = findGymMemberById(db, pMid, pStore.id);
      if (!pMember) return json(res, 404, { error: 'Member not found.' });
      var profile = null;
      try { profile = db.prepare('SELECT * FROM gym_member_profiles WHERE member_id = ?').get(pMid); } catch(e){}
      var metrics = [];
      try { metrics = db.prepare('SELECT * FROM gym_body_metrics WHERE member_id = ? ORDER BY measured_at ASC').all(pMid); } catch(e){}
      var payments = [];
      try { payments = db.prepare('SELECT * FROM gym_member_payments WHERE member_id = ? ORDER BY created_at DESC').all(pMid); } catch(e){}
      return json(res, 200, { ok: true, member: pMember, profile: profile, metrics: metrics, payments: payments });
    }

    // Owner: save/upsert member profile
    if (urlPath === '/api/ecosystem/gym/member-profile' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var psStore = ownerGymStore();
      if (!psStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, psStore)) return;
      switchToStoreOwner(psStore.id);
      var psMid = String(body.member_id || '');
if (!findGymMemberById(db, psMid, psStore.id)) return json(res, 404, { error: 'Member not found.' });
      var exists = db.prepare('SELECT id FROM gym_member_profiles WHERE member_id = ?').get(psMid);
var vals = [Math.min(300, Math.max(0, Number(body.height_cm) || 0)), String(body.gender || '').slice(0, 30), String(body.dob || '').slice(0, 20), String(body.goal || '').slice(0, 200), String(body.activity_level || 'moderate').slice(0, 30), String(body.health_conditions || '').slice(0, 1000), String(body.emergency_contact || '').slice(0, 200), String(body.emergency_phone || '').slice(0, 40), String(body.notes || '').slice(0, 2000)];
      if (exists) {
        var upStmt = db.prepare('UPDATE gym_member_profiles SET height_cm = ?, gender = ?, dob = ?, goal = ?, activity_level = ?, health_conditions = ?, emergency_contact = ?, emergency_phone = ?, notes = ?, updated_at = datetime(\'now\') WHERE member_id = ?');
        upStmt.run.apply(upStmt, vals.concat([psMid]));
      } else {
        var pid = 'gmp_' + generateId();
        var insStmt = db.prepare('INSERT INTO gym_member_profiles (id, store_id, member_id, height_cm, gender, dob, goal, activity_level, health_conditions, emergency_contact, emergency_phone, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        insStmt.run.apply(insStmt, [pid, psStore.id, psMid].concat(vals));
      }
      return json(res, 200, { ok: true, profile: db.prepare('SELECT * FROM gym_member_profiles WHERE member_id = ?').get(psMid) });
    }

    // Owner: add a body-metrics entry (progress tracking)
    if (urlPath === '/api/ecosystem/gym/metrics/add' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var mStore = ownerGymStore();
      if (!mStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, mStore)) return;
      switchToStoreOwner(mStore.id);
      var mmid = String(body.member_id || '');
var mmember = findGymMemberById(db, mmid, mStore.id);
      if (!mmember) return json(res, 404, { error: 'Member not found.' });
var w = Math.min(1000, Math.max(0, Number(body.weight_kg) || 0));
var h = Math.min(300, Math.max(0, Number(body.height_cm) || 0));
      var bmi = h > 0 ? Math.round((w / ((h / 100) * (h / 100))) * 10) / 10 : 0;
      var mId = 'gbm_' + generateId();
      db.prepare('INSERT INTO gym_body_metrics (id, store_id, member_id, weight_kg, body_fat, muscle_kg, bmi, chest_cm, waist_cm, hip_cm, bicep_cm, thigh_cm, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
        .run(mId, mStore.id, mmid, w, Math.min(1000, Math.max(0, Number(body.body_fat) || 0)), Math.min(1000, Math.max(0, Number(body.muscle_kg) || 0)), bmi, Math.min(1000, Math.max(0, Number(body.chest_cm) || 0)), Math.min(1000, Math.max(0, Number(body.waist_cm) || 0)), Math.min(1000, Math.max(0, Number(body.hip_cm) || 0)), Math.min(1000, Math.max(0, Number(body.bicep_cm) || 0)), Math.min(1000, Math.max(0, Number(body.thigh_cm) || 0)));
      return json(res, 201, { ok: true, id: mId, bmi: bmi, metrics: db.prepare('SELECT * FROM gym_body_metrics WHERE member_id = ? ORDER BY measured_at ASC').all(mmid) });
    }

    // ============ BILLING, RENEWALS & MEMBERSHIP ============
    // Renew: extend expiry by the member's plan duration, record payment
    if (urlPath === '/api/ecosystem/gym/member/renew' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var rStore = ownerGymStore();
      if (!rStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, rStore)) return;
      switchToStoreOwner(rStore.id);
      var rMid = String(body.member_id || '');
var rMember = findGymMemberById(db, rMid, rStore.id);
      if (!rMember) return json(res, 404, { error: 'Member not found.' });
var days = Math.floor(Number(body.days || 0));
      if (!days) {
        var planRow = null;
        try { planRow = db.prepare('SELECT * FROM gym_plans WHERE store_id = ? AND name = ?').get(rStore.id, rMember.plan); } catch(e){}
        days = (planRow && planRow.duration_days) ? Number(planRow.duration_days) : 30;
      }
      var base = rMember.expiry && String(rMember.expiry) >= new Date().toISOString().slice(0, 10) ? new Date(String(rMember.expiry) + 'T23:59:59') : new Date();
    if (!isFinite(days) || days < 1 || days > 730) return json(res, 400, { error: 'Days must be between 1 and 730.' });
      base.setDate(base.getDate() + days);
      var newExpiry = base.toISOString().slice(0, 10);
var amount = Number(body.amount != null ? body.amount : rMember.price || 0);
if (!isFinite(amount) || amount < 0) amount = 0;
      db.prepare('UPDATE gym_members SET expiry = ?, status = ?, updated_at = datetime(\'now\'), last_renewed = datetime(\'now\') WHERE id = ?').run(newExpiry, 'Active', rMid);
      var payId = 'gpay_' + generateId();
      db.prepare('INSERT INTO gym_member_payments (id, store_id, member_id, member_email, member_name, type, amount, method, reference, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
.run(payId, rStore.id, rMid, rMember.email, rMember.name, String(body.type || 'renewal').slice(0, 30), amount, String(body.method || 'cash').slice(0, 30), String(body.reference || '').slice(0, 120), 'Renewed ' + days + ' days');
      return json(res, 200, { ok: true, expiry: newExpiry, days: days, amount: amount });
    }

    // Freeze a membership (pause billing) with optional duration
    if (urlPath === '/api/ecosystem/gym/member/freeze' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var fStore = ownerGymStore();
      if (!fStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, fStore)) return;
      switchToStoreOwner(fStore.id);
      var fMid = String(body.member_id || '');
if (!findGymMemberById(db, fMid, fStore.id)) return json(res, 404, { error: 'Member not found.' });
      db.prepare('UPDATE gym_members SET status = ?, updated_at = datetime(\'now\') WHERE id = ?').run('Frozen', fMid);
      return json(res, 200, { ok: true, status: 'Frozen' });
    }

    // Unfreeze a membership
    if (urlPath === '/api/ecosystem/gym/member/unfreeze' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var uStore = ownerGymStore();
      if (!uStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, uStore)) return;
      switchToStoreOwner(uStore.id);
      var uMid = String(body.member_id || '');
      if (!findGymMemberById(db, uMid, uStore.id)) return json(res, 404, { error: 'Member not found.' });
      db.prepare('UPDATE gym_members SET status = ?, updated_at = datetime(\'now\') WHERE id = ?').run('Active', uMid);
      return json(res, 200, { ok: true, status: 'Active' });
    }

    // Transfer / upgrade-downgrade plan, record payment
    if (urlPath === '/api/ecosystem/gym/member/transfer' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var tStore = ownerGymStore();
      if (!tStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, tStore)) return;
      switchToStoreOwner(tStore.id);
      var tm = String(body.member_id || '');
var tMem = findGymMemberById(db, tm, tStore.id);
      if (!tMem) return json(res, 404, { error: 'Member not found.' });
      var newPlan = String(body.plan || tMem.plan).slice(0, 120);
      var newPrice = Number(body.price != null ? body.price : tMem.price);
      if (!isFinite(newPrice) || newPrice < 0) newPrice = 0;
      if (newPrice > 100000000) newPrice = 100000000;
      var was = tMem.plan;
      db.prepare('UPDATE gym_members SET plan = ?, price = ?, updated_at = datetime(\'now\') WHERE id = ?').run(newPlan, newPrice, tm);
      var tpId = 'gpay_' + generateId();
      db.prepare('INSERT INTO gym_member_payments (id, store_id, member_id, member_email, member_name, type, amount, method, reference, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
.run(tpId, tStore.id, tm, tMem.email, tMem.name, String(body.type || 'upgrade').slice(0, 30), newPrice, String(body.method || 'cash').slice(0, 30), String(body.reference || '').slice(0, 120), String('Plan changed: ' + was + ' -> ' + newPlan).slice(0, 500));
      return json(res, 200, { ok: true, plan: newPlan, price: newPrice });
    }

    // Owner: list all member payments for a store
    if (urlPath === '/api/ecosystem/gym/payments' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var gpStore = ownerGymStore();
      if (!gpStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, gpStore)) return;
      switchToStoreOwner(gpStore.id);
      var gpayments = [];
      try { gpayments = db.prepare('SELECT * FROM gym_member_payments WHERE store_id = ? ORDER BY created_at DESC').all(gpStore.id); } catch(e){}
      return json(res, 200, { ok: true, store_id: gpStore.id, payments: gpayments });
    }

    // Owner: delete a member
    if (urlPath === '/api/ecosystem/gym/member/delete' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var gdStore = ownerGymStore();
      if (!gdStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, gdStore)) return;
      switchToStoreOwner(gdStore.id);
      var gdMid = String(body.member_id || '');
      var gdMem = findGymMemberById(db, gdMid, gdStore.id);
      if (!gdMem) return json(res, 404, { error: 'Member not found.' });
      var gdEmail = String(gdMem.email || '').trim().toLowerCase();
      db.prepare('DELETE FROM gym_member_profiles WHERE member_id = ?').run(gdMid);
      db.prepare('DELETE FROM gym_body_metrics WHERE member_id = ?').run(gdMid);
      if (gdEmail) db.prepare('DELETE FROM gym_class_bookings WHERE store_id = ? AND member_email = ?').run(gdStore.id, gdEmail);
      db.prepare('DELETE FROM gym_members WHERE id = ?').run(gdMid);
      return json(res, 200, { ok: true });
    }

    // Owner: add a one-off payment (PT, products, etc.)
    if (urlPath === '/api/ecosystem/gym/payment/add' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var aStore = ownerGymStore();
      if (!aStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, aStore)) return;
      switchToStoreOwner(aStore.id);
      var am = String(body.member_id || '');
var aMem = findGymMemberById(db, am);
if (aMem && String(aMem.store_id || '') !== String(aStore.id || '')) aMem = null;
      if (!aMem) return json(res, 404, { error: 'Member not found.' });
var apId = 'gpay_' + generateId();
var apAmount = Number(body.amount || 0);
if (!isFinite(apAmount) || apAmount < 0) apAmount = 0;
if (apAmount > 100000000) apAmount = 100000000;
      db.prepare('INSERT INTO gym_member_payments (id, store_id, member_id, member_email, member_name, type, amount, method, reference, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
.run(apId, aStore.id, am, aMem.email, aMem.name, String(body.type || 'other').slice(0, 30), apAmount, String(body.method || 'cash').slice(0, 30), String(body.reference || '').slice(0, 120), String(body.note || '').slice(0, 500));
      return json(res, 201, { ok: true, id: apId });
    }

    // Owner: renewals due within N days
    if (urlPath === '/api/ecosystem/gym/renewals-due' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var rdStore = ownerGymStore();
      if (!rdStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, rdStore)) return;
      switchToStoreOwner(rdStore.id);
var horizon = Math.floor(Number(new URL(req.url, 'http://localhost').searchParams.get('days') || 14));
if (!isFinite(horizon) || horizon < 1) horizon = 14;
if (horizon > 90) horizon = 90;
      var today = new Date().toISOString().slice(0, 10);
      var horizonDate = new Date(Date.now() + horizon * 86400000).toISOString().slice(0, 10);
      var rows = db.prepare('SELECT * FROM gym_members WHERE store_id = ? AND status = ? ORDER BY expiry ASC').all(rdStore.id, 'Active');
      var due = rows.filter(function(m) { return m.expiry && m.expiry >= today && m.expiry <= horizonDate; })
        .map(function(m) { var d = Math.max(0, Math.round((new Date(m.expiry + 'T00:00:00').getTime() - Date.now()) / 86400000)); return Object.assign({}, m, { days_left: d }); });
      var expired = rows.filter(function(m) { return m.expiry && m.expiry < today; }).map(function(m) { return Object.assign({}, m, { days_left: Math.round((Date.now() - new Date(m.expiry + 'T00:00:00').getTime()) / 86400000) * -1 }); });
      return json(res, 200, { ok: true, horizon: horizon, due: due, expired: expired });
    }

    // ============ ATTENDANCE ANALYTICS ============
    if (urlPath === '/api/ecosystem/gym/analytics' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var anStore = ownerGymStore();
      if (!anStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, anStore)) return;
      switchToStoreOwner(anStore.id);
      var checkins = [];
      try { checkins = db.prepare('SELECT * FROM gym_checkins WHERE store_id = ?').all(anStore.id); } catch(e){}
      var members = [];
      try { members = db.prepare('SELECT * FROM gym_members WHERE store_id = ?').all(anStore.id); } catch(e){}
      var today = new Date().toISOString().slice(0, 10);
      // weekly trend (last 14 days)
      var trend = [];
      for (var i = 13; i >= 0; i--) {
        var d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        var cnt = checkins.filter(function(c) { return c.date === d; }).length;
        trend.push({ date: d, count: cnt });
      }
      // peak hours (from checkins time)
      var hours = {};
      checkins.forEach(function(c) { if (c.time) { var h = c.time.slice(0, 2); hours[h] = (hours[h] || 0) + 1; } });
      var peakHours = Object.keys(hours).map(function(h) { return { hour: h + ':00', count: hours[h] }; }).sort(function(a, b) { return b.count - a.count; });
      // member streaks (consecutive check-in days per member)
      var streakMap = {};
      var byMember = {};
      checkins.forEach(function(c) { (byMember[c.member_email] = byMember[c.member_email] || {})[c.date] = true; });
      Object.keys(byMember).forEach(function(email) {
        var days = Object.keys(byMember[email]).sort();
        var best = 0, cur = 0, prev = null;
        days.forEach(function(d) {
          if (prev && (new Date(d) - new Date(prev)) === 86400000) cur++; else cur = 1;
          if (cur > best) best = cur; prev = d;
        });
        streakMap[email] = best;
      });
      // status breakdown
      var statusCounts = { Active: 0, Frozen: 0, Expired: 0, Inactive: 0 };
      members.forEach(function(m) {
        if (m.status === 'Frozen') statusCounts.Frozen++;
        else if (m.expiry && m.expiry < today) statusCounts.Expired++;
        else if (m.status === 'Inactive') statusCounts.Inactive++;
        else statusCounts.Active++;
      });
      // retention: active now vs members with any check-in in last 30 days
      var last30 = new Set();
      checkins.forEach(function(c) { if (c.date >= new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)) last30.add(c.member_email); });
      var classStats = [];
      try {
        var classes = db.prepare('SELECT * FROM gym_classes WHERE store_id = ?').all(anStore.id);
        classStats = classes.map(function(c) {
          var b = db.prepare('SELECT COUNT(*) as c FROM gym_class_bookings WHERE class_id = ? AND status = ?').get(c.id, 'booked').c;
          return { id: c.id, name: c.name, capacity: c.capacity, enrolled: b,utilization: Math.min(100, Math.round((b / (Number(c.capacity) || 1)) * 100)), day: c.day, start_time: c.start_time };
        }).sort(function(a, b) { return b.utilization - a.utilization; });
      } catch(e){}
      var totalRevenue = 0;
      try { totalRevenue = db.prepare('SELECT COALESCE(SUM(amount),0) as s FROM gym_member_payments WHERE store_id = ?').get(anStore.id).s; } catch(e){}
      return json(res, 200, { ok: true, trend: trend, peak_hours: peakHours, streaks: streakMap, status: statusCounts, total_members: members.length, active_30d: last30.size, total_revenue: totalRevenue, class_utilization: classStats });
    }

    // ============ STAFF MANAGEMENT ============
    if (urlPath === '/api/ecosystem/gym/staff' && method === 'GET') {
      if (requireLogin(res, user)) return;
      var stStore = ownerGymStore();
      if (!stStore) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, stStore)) return;
      switchToStoreOwner(stStore.id);
      var staff = [];
      try { staff = db.prepare('SELECT * FROM gym_staff WHERE store_id = ? ORDER BY created_at ASC').all(stStore.id); } catch(e){}
      return json(res, 200, { ok: true, store_id: stStore.id, staff: staff });
    }

    if (urlPath === '/api/ecosystem/gym/staff' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var st2 = ownerGymStore();
      if (!st2) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, st2)) return;
      switchToStoreOwner(st2.id);
      var stName = String(body.name || '').trim();
      if (!stName) return json(res, 400, { error: 'Staff name required.' });
      var stId = String(body.id || '');
      if (stId) {
        var stRow = db.prepare('SELECT * FROM gym_staff WHERE id = ? AND store_id = ?').get(stId, st2.id);
        if (!stRow) return json(res, 404, { error: 'Staff not found.' });
        db.prepare('UPDATE gym_staff SET name = ?, role = ?, email = ?, phone = ?, salary = ?, commission_pct = ?, specialty = ?, active = ?, joined = ? WHERE id = ?')
.run(stName.slice(0, 200), String(body.role || stRow.role).slice(0, 60), String(body.email || '').slice(0, 200), String(body.phone || '').slice(0, 40), Math.min(100000000, Math.max(0, Number(body.salary) || 0)), Math.min(100, Math.max(0, Number(body.commission_pct) || 0)), String(body.specialty || '').slice(0, 200), body.active === 0 ? 0 : 1, String(body.joined || stRow.joined).slice(0, 20), stId);
        return json(res, 200, { ok: true });
      }
      var nStaff = 'gst_' + generateId();
      db.prepare('INSERT INTO gym_staff (id, store_id, name, role, email, phone, salary, commission_pct, specialty, active, joined) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
.run(nStaff, st2.id, stName.slice(0, 200), String(body.role || 'trainer').slice(0, 60), String(body.email || '').slice(0, 200), String(body.phone || '').slice(0, 40), Math.min(100000000, Math.max(0, Number(body.salary) || 0)), Math.min(100, Math.max(0, Number(body.commission_pct) || 0)), String(body.specialty || '').slice(0, 200), body.active === 0 ? 0 : 1, String(body.joined || new Date().toISOString().slice(0, 10)).slice(0, 20));
      return json(res, 201, { ok: true, id: nStaff });
    }

    if (urlPath === '/api/ecosystem/gym/staff/delete' && method === 'POST') {
      if (requireLogin(res, user)) return;
      var st3 = ownerGymStore();
      if (!st3) return json(res, 404, { error: 'Gym store not found.' });
      if (requireStoreOwner(res, user, st3)) return;
      switchToStoreOwner(st3.id);
      var stDel = String(body.id || '');
      var stRow2 = db.prepare('SELECT * FROM gym_staff WHERE id = ? AND store_id = ?').get(stDel, st3.id);
      if (!stRow2) return json(res, 404, { error: 'Staff not found.' });
      db.prepare('DELETE FROM gym_staff WHERE id = ?').run(stDel);
      return json(res, 200, { ok: true });
    }

    // ============ AI GYM INSTRUCTOR ============
    if (urlPath === '/api/ecosystem/gym/trainer' && method === 'POST') {
      if (requireLogin(res, user)) return;
var tEmail = (user.isAdmin ? String(body.email || user.email || '') : String(user.email || '')).trim().toLowerCase();
     if (publicRateLimited(req, 'trainer-' + user.id, 40, 3600000)) return json(res, 429, { error: 'Too many requests. Please try again later.' });
var tQuery = String(body.query || '').slice(0, 1000);
      var tGoal = String(body.goal || 'general').slice(0, 60);
      var tLevel = String(body.level || 'beginner').slice(0, 30);
      var tDuration = Number(body.duration || 45);
      var tPlan = String(body.plan || '').slice(0, 60);
      if (tQuery && tQuery.length < 2) return json(res, 400, { error: 'Query too short.' });

      var memberRow = scanOne('SELECT gm.* FROM gym_members gm WHERE gm.email = ?', [tEmail]);
      var planName = tPlan || (memberRow && memberRow.plan) || 'Standard';
      var goal = tGoal === 'general' && memberRow ? (String(memberRow.plan || '').toLowerCase().indexOf('premium') !== -1 ? 'muscle' : 'general') : tGoal;

      function aiResponse(type, payload) {
        return json(res, 200, Object.assign({ ok: true, provider: 'ai-instructor', type: type, email: tEmail, member: memberRow ? memberRow.name : '', plan: planName }, payload));
      }

      function buildSession(goalKey) {
        var g = (goalKey || 'general').toLowerCase();
        var focus = 'Full Body';
        if (g === 'muscle' || g === 'strength' || g === 'gain' || g === 'bulk') focus = 'Push / Pull';
        if (g === 'fatloss' || g === 'weight' || g === 'cut' || g === 'slim') focus = 'HIIT + Cardio';
        if (g === 'abs' || g === 'core' || g === 'sixpack') focus = 'Core + Abs';
        var dur = tDuration > 0 ? tDuration : 45;
        var minutes = Math.max(15, Math.min(90, dur));
        var parts = [];
        parts.push({ name: 'Warm-up', time: 8, items: ['Arm circles x15 each side', 'Torso twists x20', 'Leg swings x12 each', 'Light jog on treadmill 4 min'] });
        var main = [];
        if (focus === 'Push / Pull') {
          main = [
            { name: 'Push-ups', sets: 4, reps: tLevel === 'beginner' ? '8-10' : '12-15', rest: '60s' },
            { name: 'Dumbbell Press', sets: 4, reps: tLevel === 'beginner' ? '8-10' : '10-12', rest: '60s' },
            { name: 'Lat Pulldown', sets: 4, reps: '10-12', rest: '60s' },
            { name: 'Seated Row', sets: 3, reps: '10-12', rest: '60s' },
            { name: 'Squats', sets: 4, reps: tLevel === 'beginner' ? '10' : '12-15', rest: '90s' },
            { name: 'Leg Press', sets: 3, reps: '12-15', rest: '90s' }
          ];
        } else if (focus === 'HIIT + Cardio') {
          main = [
            { name: 'Jumping Jacks', sets: 4, reps: '40s work / 20s rest', rest: '20s' },
            { name: 'Mountain Climbers', sets: 4, reps: '40s work / 20s rest', rest: '20s' },
            { name: 'High Knees', sets: 4, reps: '40s work / 20s rest', rest: '20s' },
            { name: 'Burpees', sets: 4, reps: '12-15', rest: '45s' },
            { name: 'Plank', sets: 3, reps: '45s hold', rest: '30s' },
            { name: 'Treadmill Incline Walk', sets: 1, reps: minutes + ' min @ 3% incline', rest: '—' }
          ];
        } else if (focus === 'Core + Abs') {
          main = [
            { name: 'Ab Crunch Machine', sets: 3, reps: '12-15', rest: '45s' },
            { name: 'Cable Crunches', sets: 3, reps: '12-15', rest: '45s' },
            { name: 'Hanging Leg Raises', sets: 3, reps: '10-12', rest: '45s' },
            { name: 'Torso Rotation (Cable)', sets: 3, reps: '12 each side', rest: '45s' },
            { name: 'Plank', sets: 3, reps: '45-60s hold', rest: '30s' },
            { name: 'Back Extension', sets: 3, reps: '15', rest: '45s' }
          ];
        } else {
          main = [
            { name: 'Bodyweight Squats', sets: 3, reps: '12-15', rest: '45s' },
            { name: 'Push-ups', sets: 3, reps: tLevel === 'beginner' ? '6-8' : '10-12', rest: '45s' },
            { name: 'Dumbbell Rows', sets: 3, reps: '10-12', rest: '60s' },
            { name: 'Plank', sets: 3, reps: '30-45s hold', rest: '30s' },
            { name: 'Lunges', sets: 3, reps: '10 each leg', rest: '45s' },
            { name: 'Shoulder Press', sets: 3, reps: '10-12', rest: '60s' }
          ];
        }
        parts.push({ name: 'Main Workout', time: Math.max(20, minutes - 13), items: main });
        parts.push({ name: 'Cool-down', time: 5, items: ['Hamstring stretch 30s', 'Quad stretch 30s', 'Chest stretch 30s', 'Deep breathing 1 min'] });
        return { focus: focus, goal: goalKey, level: tLevel, totalMinutes: minutes, parts: parts };
      }

      function machineGuide(key) {
        var k = String(key).toLowerCase();
        var lib = {
          'treadmill': { name: 'Treadmill', muscles: 'cardio / fat loss', how: 'Start slow 5-6 km/h. Warm up 3 min, then raise speed or incline. Walk or jog with upright posture, arms swinging naturally, soft foot strikes.', tips: 'Keep your chest up and don\u2019t hold the rails \u2014 that cuts your work by up to 20%.', 'common': 'Slouching and death-gripping the handles.' },
          'elliptical': { name: 'Elliptical / Cross Trainer', muscles: 'cardio / full body', how: 'Step on, grip handles, keep a gentle push-pull rhythm. Maintain steady resistance that lets you talk, then raise it as you warm up.', tips: 'Stand tall, engage core, don\u2019t lean on the console.', 'common': 'Holding the moving handles and letting the machine do the work.' },
          'bike': { name: 'Stationary Bike', muscles: 'legs / cardio', how: 'Set the seat so your knee is slightly bent at the bottom of the pedal stroke. Start easy resistance, keep a smooth cadence 70-90 rpm.', tips: 'Pedal with the ball of your foot, don\u2019t rock your hips.', 'common': 'Seat too low/high causing knee strain.' },
          'rowing machine': { name: 'Rowing Machine', muscles: 'back / legs / arms / cardio', how: 'Push with legs first, then lean back and pull the handle to your ribs, then reverse \u2014 arms, body, legs. Drive 60% legs, 20% back, 20% arms.', tips: 'Keep your back neutral. Use a full, smooth stroke \u2014 don\u2019t jerk.', 'common': 'Pulling with arms only and rounding the back.' },
          'leg press': { name: 'Leg Press', muscles: 'quads / glutes / hamstrings', how: 'Sit in, plant feet shoulder-width on the platform, release safety, lower the sled until knees are ~90\u00b0, push through the whole foot.', tips: 'Keep lower back flat on the pad. Don\u2019t lock knees at the top.', 'common': 'Letting knees cave in or going too deep past your flexibility.' },
          'leg curl': { name: 'Leg Curl Machine', muscles: 'hamstrings', how: 'Lie face down, pad on the back of ankles. Curl heels toward glutes in a controlled motion, pause, lower slowly.', tips: 'Don\u2019t swing your hips off the pad. Keep a slow tempo.', 'common': 'Using momentum and arching the back.' },
          'leg extension': { name: 'Leg Extension Machine', muscles: 'quads', how: 'Sit with pad on front of ankles, extend legs until straight, pause briefly, lower with control.', tips: 'Don\u2019t let the weight drop. Keep your hips planted.', 'common': 'Bouncing the weight and hyperextending the knees.' },
          'hack squat': { name: 'Hack Squat', muscles: 'quads / glutes', how: 'Stand on the platform, shoulders under the pads, lower until thighs are parallel-ish, press up through mid-foot.', tips: 'Keep toes forward or slightly out. Chest up, back flat against the pad.', 'common': 'Going too shallow or rounding the lower back.' },
          'smith machine': { name: 'Smith Machine', muscles: 'full body (guided squats, presses)', how: 'Set the bar hooks at shoulder height. For squats: bar on upper back, feet slightly forward, lower into a squat, push straight up along the rails.', tips: 'The fixed path helps beginners, but keep form strict \u2014 it can also lock you into bad patterns.', 'common': 'Leaning too far forward on the squat.' },
          'cable machine': { name: 'Cable Machine', muscles: 'full body (hundreds of moves)', how: 'Adjust pulley height, pick the right handle. Keep tension on the cable through the whole range and move in a controlled line.', tips: 'Set the pulley at the right height \u2014 low for rows, mid for presses, high for pulldowns.', 'common': 'Using too much weight and letting the stack slam.' },
          'lat pulldown': { name: 'Lat Pulldown Machine', muscles: 'back / lats / biceps', how: 'Grip bar wider than shoulders, sit and brace your thighs under the pad. Pull bar down to upper chest, squeeze lats, return slowly.', tips: 'Lean back slightly and pull with your lats, not your arms.', 'common': 'Pulling the bar behind your neck.' },
          'seated row': { name: 'Seated Row Machine', muscles: 'back / rear delts / biceps', how: 'Sit with knees slightly bent, feet on platform. Pull the handle to your abdomen, squeeze shoulder blades, return with control.', tips: 'Keep your back straight and chest proud.', 'common': 'Leaning too far back and rounding the spine.' },
          'chest press': { name: 'Chest Press Machine', muscles: 'chest / triceps / shoulders', how: 'Adjust seat so handles are at mid-chest. Press forward until arms nearly straight, pause, return slowly.', tips: 'Keep shoulders down and back against the pad.', 'common': 'Shrugging shoulders or bouncing at the end.' },
          'pec deck': { name: 'Pec Deck / Butterfly', muscles: 'chest', how: 'Sit with forearms or handles at chest level, squeeze the pads together in front of you, hold, open slowly.', tips: 'Control the opening \u2014 don\u2019t let the stack pull your arms apart.', 'common': 'Using shoulders instead of chest to squeeze.' },
          'shoulder press': { name: 'Shoulder Press Machine', muscles: 'shoulders / triceps', how: 'Sit with handles at shoulder height, press up until arms extend, lower slowly to ear level.', tips: 'Keep core tight and don\u2019t arch your back.', 'common': 'Locking elbows or pressing behind your head.' },
          'bicep curl': { name: 'Bicep Curl Machine', muscles: 'biceps', how: 'Sit with elbows on the pad, curl the handles up in a smooth arc, squeeze at top, lower slowly.', tips: 'Don\u2019t let your elbows lift off the pad.', 'common': 'Swinging the weight up with momentum.' },
          'triceps pushdown': { name: 'Triceps Pushdown (cable)', muscles: 'triceps', how: 'Stand facing cable, grip the bar, elbows pinned to your sides. Push the bar down until arms straight, pause, return slowly.', tips: 'Keep elbows still \u2014 only your forearms should move.', 'common': 'Elbows flaring out or leaning into the cable.' },
          'ab crunch machine': { name: 'Ab Crunch Machine', muscles: 'abs', how: 'Sit, place feet under pads and arms on the handles. Crunch down toward your thighs, exhale, squeeze, return slowly.', tips: 'Use your abs, not your arms or legs, to drive the crunch.', 'common': 'Jerking the weight with momentum.' },
          'torso rotation': { name: 'Torso Rotation / Rotary Torso', muscles: 'obliques / core', how: 'Sit with torso against pad, grip handles, rotate side to side in a controlled arc.', tips: 'Keep hips square and pivot from your waist.', 'common': 'Moving the hips and using the whole body.' },
          'back extension': { name: 'Back Extension Bench', muscles: 'lower back / glutes', how: 'Anchor your ankles, hips on the pad, cross arms. Hinge forward slowly, then lift back up to a straight line.', tips: 'Don\u2019t hyperextend at the top \u2014 stop when your body is straight.', 'common': 'Arching too far up or rounding too far down.' },
          'hip abduction': { name: 'Hip Abduction Machine', muscles: 'glutes / outer thighs', how: 'Sit with knees against the outer pads, push outward against resistance, squeeze, return slowly.', tips: 'Keep your back pressed into the seat.', 'common': 'Using body lean to swing the weight.' }
        };
        if (lib[k]) return lib[k];
        for (var mk in lib) {
          if (k.indexOf(mk) !== -1 || mk.indexOf(k) !== -1) return lib[mk];
        }
        return null;
      }

      function machinesForGoal(goalKey) {
        var g = (goalKey || '').toLowerCase();
        if (g === 'fatloss' || g === 'weight' || g === 'cut' || g === 'slim') {
          return 'For fat loss, rotate the cardio machines: Treadmill (steady incline walk or intervals), Elliptical, Stationary Bike, and Rowing Machine. Add the Smith Machine or Leg Press for resistance work to keep muscle while losing fat.';
        }
        if (g === 'abs' || g === 'core' || g === 'sixpack') {
          return 'For abs/core: Ab Crunch Machine, Cable Crunches, Torso Rotation, Back Extension, and Hanging Leg Raises (if available). Machine tip: set a weight you can do 12-15 clean reps \u2014 control beats heavy.';
        }
        if (g === 'muscle' || g === 'strength' || g === 'gain' || g === 'bulk') {
          return 'To build muscle: Chest Press, Lat Pulldown, Seated Row, Shoulder Press, Leg Press, Leg Curl, and Hack Squat. Use heavier weights in the 6-12 rep range, 60-90s rest between sets.';
        }
        return 'Use compound machines first \u2014 Leg Press, Chest Press, Lat Pulldown, Seated Row \u2014 then add isolation machines like Leg Curl, Bicep Curl, and Pec Deck. Ask me \u201cwhich machine for chest\u201d or \u201chow to use the leg press\u201d anytime.';
      }

      function exerciseForm(name) {
        var forms = {
          'push-ups': { how: 'Hands slightly wider than shoulders, body in a straight line. Lower chest to floor, keep elbows at ~45\u00b0, push back up.', tips: 'Engage core. Don\u2019t let hips sag.','common': 'Elbows flaring too wide, hips dipping.' },
          'squats': { how: 'Feet shoulder-width, toes slightly out. Sit back and down as if into a chair, knees tracking over toes, chest up.', tips: 'Keep heels planted. Drive through mid-foot.', 'common': 'Knees caving in, heels lifting.' },
          'plank': { how: 'Forearms on floor, elbows under shoulders, body straight from head to heels. Hold.', tips: 'Tighten glutes and abs. Don\u2019t hold your breath.', 'common': 'Hips sagging or piking up.' },
          'dumbbell press': { how: 'Lie on bench, dumbbells at chest level, palms forward. Press up until arms extend, lower slowly.', tips: 'Keep wrists straight. Don\u2019t bounce at the bottom.', 'common': 'Locking elbows at the top.' },
          'lat pulldown': { how: 'Grip bar wider than shoulders, pull down to upper chest, squeeze lats, return slowly.', tips: 'Lean back slightly. Pull with lats, not arms.', 'common': 'Pulling bar behind the neck.' },
          'seated row': { how: 'Feet on platform, slight knee bend, pull handle to abdomen, squeeze shoulder blades.', tips: 'Keep back straight. Don\u2019t lean too far back.', 'common': 'Rounding the lower back.' },
          'burpees': { how: 'Squat, kick feet back to plank, push-up, jump feet in, jump up with hands overhead.', tips: 'Keep core tight. Land soft on toes.', 'common': 'Skipping the push-up, landing heavy.' },
          'lunges': { how: 'Step forward, lower back knee toward floor, front thigh parallel to floor. Push back to start.', tips: 'Torso upright. Front knee over ankle.', 'common': 'Front knee caving inward.' }
        };
        return forms[name] || { how: 'Follow the machine/equipment diagram and keep controlled, full range-of-motion reps with good posture.', tips: 'Start light, focus on form before adding weight.', 'common': 'Using momentum instead of muscle.' };
      }

      function bodyPartMachines(part) {
        var p = String(part || '').toLowerCase();
        var map = {
          'chest': 'For chest: Chest Press Machine, Pec Deck (Butterfly), and Cable Flyes. Use the Cable Machine at mid-chest height for flyes.',
          'back': 'For back: Lat Pulldown, Seated Row, and Rowing Machine. The Cable Machine with a low pulley is great for seated cable rows too.',
          'leg': 'For legs: Leg Press, Hack Squat, Leg Extension (quads), Leg Curl (hamstrings), and Hip Abduction for glutes. Add the Smith Machine for guided squats.',
          'shoulder': 'For shoulders: Shoulder Press Machine and the Cable Machine (lateral raises with a low pulley).',
          'arm': 'For arms: Bicep Curl Machine, Triceps Pushdown (cable), and Preacher Curl. The Cable Machine works both biceps and triceps.',
          'biceps': 'For biceps: Bicep Curl Machine and the Cable Machine (curl attachment).',
          'triceps': 'For triceps: Triceps Pushdown on the Cable Machine and the Chest Press (secondary).',
          'abs': 'For abs: Ab Crunch Machine, Torso Rotation (obliques), Cable Crunches, and Back Extension for the lower back.',
          'glute': 'For glutes: Hip Abduction Machine, Leg Press (feet high), Hack Squat, and Rowing Machine (drive phase).',
          'fat': 'For fat loss, rotate cardio machines: Treadmill (incline intervals), Stationary Bike, Elliptical, and Rowing Machine. Add resistance on the Smith Machine or Leg Press to keep muscle while you cut.',
          'cardio': 'For cardio: Treadmill, Stationary Bike, Elliptical, and Rowing Machine. Mix steady-state and intervals for best fat-burning results.'
        };
        for (var k in map) {
          if (p.indexOf(k) !== -1) return map[k];
        }
        return null;
      }

      if (tQuery) {
        if (isAIConfigured()) {
          return aiChat([{ role: 'user', content: tQuery }], {
            role: 'gym-member',
            member: memberRow ? memberRow.name : '',
            plan: planName,
            goal: goal,
            level: tLevel
          }).then(function(aiResult) {
            if (aiResult && aiResult.ok && aiResult.content) {
              return aiResponse('reply', { reply: aiResult.content, session: buildSession(goal), engine: 'openai' });
            }
            return heuristicReply();
          }).catch(function() { return heuristicReply(); });
        }
        return heuristicReply();
      }

      return aiResponse('session', Object.assign(buildSession(goal), { engine: 'heuristic' }));

      function heuristicReply() {
        var q = tQuery.toLowerCase();
        var out = { reply: '', suggestion: null };
        if (q.indexOf('what machines') !== -1 || q.indexOf('list of machines') !== -1 || q.indexOf('all machines') !== -1 || q.indexOf('machines are there') !== -1 || (q.indexOf('what equipment') !== -1 && q.indexOf('gym') !== -1) || q.indexOf('equipment should i use') !== -1) {
          out.reply = machinesForGoal(goal);
        } else if (q.indexOf('which machine') !== -1 || q.indexOf('what machine') !== -1 || q.indexOf('machine for') !== -1 || q.indexOf('which machines') !== -1) {
          var mTarget = q.replace(/.*(which machines|machines for|machine for|which machine|what machines|what machine)\s*(is|should i use|to use|for)?\s*/i, '').trim().replace(/[?]/g, '');
          var mKey = mTarget.split(' ')[0];
          var mg = machineGuide(mKey);
          if (mg) {
            out.reply = 'For ' + (mTarget || mKey) + ', use the ' + mg.name + ' (works ' + mg.muscles + '). How to use it: ' + mg.how + ' Tip: ' + mg.tips + ' Common mistake: ' + mg['common'];
          } else {
            var bm = bodyPartMachines(mTarget);
            if (bm) {
              out.reply = bm;
            } else {
              out.reply = machinesForGoal(goal) + ' Tell me a specific one (e.g. "which machine for chest", "how to use the leg press") and I\u2019ll give you step-by-step setup.';
            }
          }
        } else if (q.indexOf('machine') !== -1 && (q.indexOf('use') !== -1 || q.indexOf('how') !== -1 || q.indexOf('do') !== -1 || q.indexOf('set up') !== -1)) {
          var mUse = q.replace(/.*(how to use|how do i use|how do you use|set up|use)\s*(the|a)?\s*/i, '').trim().replace(/[?]/g, '');
          var mUseKey = mUse.split(' ')[0];
          var mug = machineGuide(mUseKey || mUse);
          if (mug) {
            out.reply = mug.name + ' (' + mug.muscles + '): ' + mug.how + ' Tip: ' + mug.tips + ' Common mistake: ' + mug['common'];
          } else {
            out.reply = machinesForGoal(goal);
          }
        } else if (q.indexOf('how') !== -1 && q.indexOf('use') !== -1) {
          var mUse2 = q.replace(/.*(how to use|how do i use|how do you use|how can i use)\s*(the|a)?\s*/i, '').trim().replace(/[?]/g, '');
          var mUse2Key = mUse2.split(' ')[0];
          var mug2 = machineGuide(mUse2Key || mUse2);
          if (mug2) {
            out.reply = 'To use the ' + mug2.name + ' (works ' + mug2.muscles + '): ' + mug2.how + ' Tip: ' + mug2.tips + ' Common mistake: ' + mug2['common'];
          } else {
            out.reply = 'I can teach you most machines in the gym \u2014 ask me like "how to use the leg press", "how to use the treadmill", or "which machine for back". ' + machinesForGoal(goal);
          }
        } else if (q.indexOf('machines') !== -1 || q.indexOf('gym machine') !== -1 || q.indexOf('equipment') !== -1) {
          out.reply = machinesForGoal(goal);
        } else if (q.indexOf('fat loss') !== -1 || q.indexOf('fatloss') !== -1 || q.indexOf('lose fat') !== -1 || q.indexOf('lose weight') !== -1 || q.indexOf('weight loss') !== -1 || q.indexOf('slim') !== -1 || q.indexOf('burn fat') !== -1 || q.indexOf('belly') !== -1) {
          out.reply = 'Fat loss is mostly a calorie deficit plus consistent training. For your ' + planName + ' plan (' + tLevel + ' level): do 4-5 sessions/week \u2014 20-30 min cardio (Treadmill, Bike, Elliptical or Rowing) plus 2 resistance days to keep muscle. Add core work 3x/week. Diet: ~1.6-2g protein per kg, more vegetables, fewer liquid calories, aim to lose 0.5-1 kg per week. Here is a fat-loss session to start.';
          out.session = buildSession('fatloss');
        } else if (q.indexOf('six pack') !== -1 || q.indexOf('six-pack') !== -1 || q.indexOf('6 pack') !== -1 || q.indexOf('6-pack') !== -1 || q.indexOf('abs') !== -1 || q.indexOf('ab workout') !== -1 || q.indexOf('core workout') !== -1 || q.indexOf('belly fat') !== -1) {
          out.reply = 'Six-pack = developed abs + low body fat. Train your core 3-4x/week with Ab Crunch Machine, Cable Crunches, Hanging Leg Raises, Torso Rotation and Planks (12-15 reps, controlled). But no amount of crunches reveals abs if body fat is high \u2014 pair it with a calorie deficit and cardio. Here is your core session.';
          out.session = buildSession('abs');
        } else if ((q.indexOf('increase') !== -1 || q.indexOf('gain') !== -1 || q.indexOf('bigger') !== -1 || q.indexOf('bulk') !== -1 || q.indexOf('build muscle') !== -1 || q.indexOf('grow') !== -1) && (q.indexOf('body') !== -1 || q.indexOf('muscle') !== -1 || q.indexOf('weight') !== -1)) {
          out.reply = 'To increase body size (bulk): eat a slight calorie surplus (+200-300 kcal/day) with ~1.8-2.2g protein per kg, and train heavy in the 6-12 rep range. Use the big machines \u2014 Leg Press, Chest Press, Lat Pulldown, Seated Row, Shoulder Press, Hack Squat. Sleep 7-9h for growth. Here is your muscle-building session.';
          out.session = buildSession('muscle');
        } else if ((q.indexOf('decrease') !== -1 || q.indexOf('reduce') !== -1 || q.indexOf('shrink') !== -1 || q.indexOf('lean') !== -1 || q.indexOf('cut') !== -1 || q.indexOf('slim down') !== -1) && (q.indexOf('body') !== -1 || q.indexOf('weight') !== -1 || q.indexOf('muscle') !== -1)) {
          out.reply = 'To decrease body weight / get lean (cut): eat a modest calorie deficit, keep protein high (~2g/kg) to preserve muscle, train 4-5x/week \u2014 mix cardio machines (Treadmill, Bike, Rowing) with resistance work. Expect 0.5-1 kg per week loss; slow and steady keeps the muscle you built. Here is your cutting session.';
          out.session = buildSession('cut');
        } else if (q.indexOf('start') !== -1 || q.indexOf('today') !== -1 || q.indexOf('begin') !== -1 || q.indexOf('workout') !== -1) {
          out.reply = 'Here is your session for today (' + planName + ' plan, ' + tLevel + ' level). Warm up well, keep the tempo steady, and stop if you feel sharp pain.';
          out.session = buildSession(goal);
        } else if (q.indexOf('how') !== -1 && q.indexOf('do') !== -1) {
          var target = q.replace(/.*(how to do|how do i do|how can i do|how to use)\s*/i, '').trim().replace(/[?]/g, '');
          var formKey = target.split(' ')[0];
          var fm = exerciseForm(formKey);
          var mgDo = machineGuide(formKey);
          if (mgDo) {
            out.reply = 'To use the ' + mgDo.name + ' (works ' + mgDo.muscles + '): ' + mgDo.how + ' Tip: ' + mgDo.tips + ' Common mistake: ' + mgDo['common'];
          } else {
            out.reply = 'Here\u2019s how to do "' + (target || formKey) + '": ' + fm.how + ' Tips: ' + fm.tips + ' Common mistake: ' + fm['common'];
          }
        } else if (q.indexOf('warm') !== -1) {
          out.reply = 'A good warm-up is 5-8 minutes: 4 min light cardio (jog/cycling), then dynamic moves \u2014 arm circles x15, torso twists x20, leg swings x12 each, bodyweight squats x10. Raise your heart rate and loosen the joints you\u2019ll use.';
        } else if (q.indexOf('rest') !== -1) {
          out.reply = 'Rest guidance: strength exercises 60-90s between sets, hypertrophy 45-60s, HIIT 20-30s (as paced). Full rest between different muscle groups is fine.';
        } else if (q.indexOf('protein') !== -1 || q.indexOf('food') !== -1 || q.indexOf('eat') !== -1 || q.indexOf('diet') !== -1) {
          out.reply = 'Fuel your training: aim for ~1.6-2.2g protein per kg bodyweight daily. Eat a balanced meal 2h before training and a protein+carb snack within 60-90 min after. Hydrate throughout.';
        } else if (q.indexOf('day') !== -1 || q.indexOf('week') !== -1 || q.indexOf('split') !== -1) {
          out.reply = 'A simple 3-day split: Mon \u2014 Upper Body, Wed \u2014 Lower Body, Fri \u2014 Full Body / Cardio. Rest at least 48h per muscle group. On your ' + planName + ' plan, consistency beats intensity \u2014 3-4 sessions/week is ideal.';
        } else if (q.indexOf('stretch') !== -1 || q.indexOf('cool') !== -1) {
          out.reply = 'Cool down with 5 min of static stretching: hamstrings, quads, chest, and glutes \u2014 hold each 30s. Then deep breathing to bring your heart rate down.';
        } else {
          out.reply = 'I\u2019m your AI gym instructor. You can ask me things like "start a workout", "how to do a squat", "warm up for me", "what should I eat", or "give me a weekly plan". I\u2019ll guide you step by step based on your ' + planName + ' plan and ' + tLevel + ' level.';
          out.session = buildSession(goal);
        }
        return aiResponse('reply', Object.assign(out, { engine: 'heuristic' }));
      }
    }
    // ============ ADVANCED INVENTORY (Restaurant) ============
    var actorName = (user && (user.name || user.email)) || 'owner';
    var invQuery = new URL(req.url, 'http://localhost').searchParams;
    function qStoreId() { return body.store_id || invQuery.get('store_id') || ''; }
    var m;
    function ensureInvIdem() {
      db.exec('CREATE TABLE IF NOT EXISTS inventory_idempotency (id TEXT PRIMARY KEY, store_id TEXT, kind TEXT, ref_id TEXT, created_at TEXT)');
    }

    // ---------- 1) STOCK ADJUSTMENTS ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/stock-adjustments$/))) {
      var saStoreId = m[1];
      var saStore = switchToStoreOwner(saStoreId);
      if (!saStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, saStore)) return null;
      var saItemId = String(body.item_id || '');
      var saQtyChange = Number(body.qty_change);
if (!saItemId || !isFinite(saQtyChange) || saQtyChange === 0 || Math.abs(saQtyChange) > 1000000) {
        return json(res, 400, { error: 'item_id and non-zero qty_change are required.' });
      }
      var saResult = adjustStock(saStoreId, saItemId, saQtyChange, 'manual_adjustment', {
reason: String(body.reason || '').slice(0, 300), createdBy: actorName, refType: 'stock_adjustment'
      });
      if (!saResult) return json(res, 404, { error: 'Item not found.' });
      if (saResult.error) return json(res, 400, { error: saResult.error, available: saResult.available });
      var saId = 'sa_' + generateId();
      db.prepare('INSERT INTO stock_adjustments (id, store_id, item_id, item_name, qty_change, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
.run(saId, saStoreId, saItemId, saResult.item_name, saQtyChange, String(body.reason || '').slice(0, 300), actorName);
      return json(res, 200, { id: saId, result: saResult });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/stock-adjustments$/))) {
      var saListStoreId = m[1];
      var saListStore = switchToStoreOwner(saListStoreId);
      if (!saListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, saListStore)) return null;
      var saRows = db.prepare('SELECT * FROM stock_adjustments WHERE store_id = ? ORDER BY created_at DESC LIMIT 200').all(saListStoreId);
      return json(res, 200, { adjustments: saRows });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/inventory-history$/))) {
      var ihStoreId = m[1];
      var ihStore = switchToStoreOwner(ihStoreId);
      if (!ihStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, ihStore)) return null;
      var ihItemId = invQuery.get('item_id') || '';
      var ihRows = ihItemId
        ? db.prepare('SELECT * FROM inventory_history WHERE store_id = ? AND item_id = ? ORDER BY created_at DESC LIMIT 300').all(ihStoreId, ihItemId)
        : db.prepare('SELECT * FROM inventory_history WHERE store_id = ? ORDER BY created_at DESC LIMIT 300').all(ihStoreId);
      return json(res, 200, { history: ihRows });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/low-stock$/))) {
      var lsStoreId = m[1];
      var lsStore = switchToStoreOwner(lsStoreId);
      if (!lsStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, lsStore)) return null;
      var lsThreshold = Number(invQuery.get('threshold')) || 5;
      var lsRows = db.prepare('SELECT * FROM menu_items WHERE store_id = ? AND stock_qty >= 0 AND stock_qty <= ? ORDER BY stock_qty ASC').all(lsStoreId, lsThreshold);
      return json(res, 200, { items: lsRows, threshold: lsThreshold });
    }

    // ---------- 2) PURCHASE ORDERS ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/purchase-orders$/))) {
      var poStoreId = m[1];
      var poStore = switchToStoreOwner(poStoreId);
      if (!poStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, poStore)) return null;
      var poItemsIn = Array.isArray(body.items) ? body.items : [];
      if (!poItemsIn.length) return json(res, 400, { error: 'At least one item is required.' });
      if (poItemsIn.length > 200) return json(res, 400, { error: 'Too many items.' });
var poBad = false;
poItemsIn.forEach(function(it) {
  var q = Number(it && it.qty_ordered) || 0;
  var c = Number(it && it.unit_cost) || 0;
if (!isFinite(q) || q < 0 || q > 1000000 || !isFinite(c) || c < 0 || c > 100000000) poBad = true;
});
if (poBad) return json(res, 400, { error: 'Quantities and costs must be zero or positive numbers.' });
var poId = 'po_' + generateId();
      var poTotal = 0;
      poItemsIn.forEach(function(it) { poTotal += (Number(it.qty_ordered) || 0) * (Number(it.unit_cost) || 0); });
      db.prepare('INSERT INTO purchase_orders (id, store_id, supplier_name, supplier_phone, status, notes, total_cost, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
.run(poId, poStoreId, String(body.supplier_name || '').slice(0, 200), String(body.supplier_phone || '').slice(0, 40), 'draft', String(body.notes || '').slice(0, 1000), poTotal, actorName);
      poItemsIn.forEach(function(it) {
        db.prepare('INSERT INTO purchase_order_items (id, po_id, item_id, item_name, qty_ordered, qty_received, unit_cost) VALUES (?, ?, ?, ?, ?, 0, ?)')
.run('poi_' + generateId(), poId, String(it.item_id || '').slice(0, 60), String(it.item_name || '').slice(0, 200), Number(it.qty_ordered) || 0, Number(it.unit_cost) || 0);
      });
      return json(res, 200, {
        purchase_order: db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(poId),
        items: db.prepare('SELECT * FROM purchase_order_items WHERE po_id = ?').all(poId)
      });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/purchase-orders$/))) {
      var poListStoreId = m[1];
      var poListStore = switchToStoreOwner(poListStoreId);
      if (!poListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, poListStore)) return null;
      var poStatusFilter = invQuery.get('status') || '';
      var poRows = poStatusFilter
        ? db.prepare('SELECT * FROM purchase_orders WHERE store_id = ? AND status = ? ORDER BY created_at DESC').all(poListStoreId, poStatusFilter)
        : db.prepare('SELECT * FROM purchase_orders WHERE store_id = ? ORDER BY created_at DESC').all(poListStoreId);
      return json(res, 200, { purchase_orders: poRows });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/purchase-orders\/([^/]+)$/))) {
      var poGetId = m[1];
      var poGetStoreId = qStoreId();
      var poGetStore = switchToStoreOwner(poGetStoreId);
      if (!poGetStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, poGetStore)) return null;
      var poGet = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND store_id = ?').get(poGetId, poGetStoreId);
      if (!poGet) return json(res, 404, { error: 'Purchase order not found.' });
      return json(res, 200, { purchase_order: poGet, items: db.prepare('SELECT * FROM purchase_order_items WHERE po_id = ?').all(poGetId) });
    }

    if (method === 'PATCH' && (m = urlPath.match(/^\/api\/ecosystem\/purchase-orders\/([^/]+)$/))) {
      var poPatchId = m[1];
      var poPatchStoreId = qStoreId();
      var poPatchStore = switchToStoreOwner(poPatchStoreId);
      if (!poPatchStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, poPatchStore)) return null;
      var poPatchRow = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND store_id = ?').get(poPatchId, poPatchStoreId);
      if (!poPatchRow) return json(res, 404, { error: 'Purchase order not found.' });
      if (poPatchRow.status === 'received' || poPatchRow.status === 'cancelled') {
        return json(res, 400, { error: 'Cannot edit a ' + poPatchRow.status + ' purchase order.' });
      }
var poPatchStatus = body.status != null ? String(body.status).trim().toLowerCase() : poPatchRow.status;
      if (body.status != null && (!/^[a-z_]{1,30}$/.test(poPatchStatus) || poPatchStatus === 'received' || poPatchStatus === 'partial')) return json(res, 400, { error: 'Invalid status.' });
      db.prepare('UPDATE purchase_orders SET status = ?, notes = ?, supplier_name = ?, supplier_phone = ? WHERE id = ?').run(
poPatchStatus,
        body.notes != null ? String(body.notes).slice(0, 1000) : poPatchRow.notes,
body.supplier_name != null ? String(body.supplier_name).slice(0, 200) : poPatchRow.supplier_name,
body.supplier_phone != null ? String(body.supplier_phone).slice(0, 40) : poPatchRow.supplier_phone,
        poPatchId
      );
      return json(res, 200, { purchase_order: db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(poPatchId) });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/purchase-orders\/([^/]+)\/receive$/))) {
      var poRecvId = m[1];
      var poRecvStoreId = qStoreId();
      var poRecvStore = switchToStoreOwner(poRecvStoreId);
      if (!poRecvStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, poRecvStore)) return null;
      var poRecvRow = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND store_id = ?').get(poRecvId, poRecvStoreId);
      if (!poRecvRow) return json(res, 404, { error: 'Purchase order not found.' });
           ensureInvIdem();
      var poRecvReqId = String(body.request_id || '').trim().slice(0, 80);
      var poRecvKey = poRecvReqId ? 'po_recv|' + poRecvId + '|' + poRecvReqId : '';
      if (poRecvKey) {
        var poRecvDone = db.prepare('SELECT id FROM inventory_idempotency WHERE id = ?').get(poRecvKey);
        if (poRecvDone) return json(res, 200, { purchase_order: db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(poRecvId), items: db.prepare('SELECT * FROM purchase_order_items WHERE po_id = ?').all(poRecvId) });
      }
      if (poRecvRow.status === 'received' || poRecvRow.status === 'cancelled') {
        return json(res, 400, { error: 'This purchase order is already ' + poRecvRow.status + '.' });
      }
      var poRecvItems = db.prepare('SELECT * FROM purchase_order_items WHERE po_id = ?').all(poRecvId);
      var poRecvOverride = Array.isArray(body.items) ? body.items : null;
      var poFindOverride = function(itemId) {
        if (!poRecvOverride) return null;
        for (var i = 0; i < poRecvOverride.length; i++) { if (poRecvOverride[i].item_id === itemId) return poRecvOverride[i]; }
        return null;
      };
      try {
        db.exec('BEGIN');
        poRecvItems.forEach(function(poi) {
          var ov = poFindOverride(poi.item_id);
var qtyToReceive = ov ? Number(ov.qty_received) : (Number(poi.qty_ordered) - Number(poi.qty_received));
if (!isFinite(qtyToReceive) || qtyToReceive < 0) qtyToReceive = 0;
var poRecvRemaining = Number(poi.qty_ordered) - Number(poi.qty_received);
if (!isFinite(poRecvRemaining) || poRecvRemaining < 0) poRecvRemaining = 0;
if (qtyToReceive > poRecvRemaining) qtyToReceive = poRecvRemaining;
          if (qtyToReceive > 0) {
var poRecvAdjustResult = adjustStock(poRecvStoreId, poi.item_id, qtyToReceive, 'purchase_receive', {
              refType: 'purchase_order', refId: poRecvId, createdBy: actorName, allowNegative: true
            });
if (poRecvAdjustResult && !poRecvAdjustResult.error && poi.unit_cost > 0) {
              db.prepare('UPDATE menu_items SET cost_price = ? WHERE id = ? AND store_id = ?').run(poi.unit_cost, poi.item_id, poRecvStoreId);
            }
if (poRecvAdjustResult && !poRecvAdjustResult.error) {
    db.prepare('UPDATE purchase_order_items SET qty_received = qty_received + ? WHERE id = ?').run(qtyToReceive, poi.id);
  }
          }
        });
        var poRecvItemsAfter = db.prepare('SELECT * FROM purchase_order_items WHERE po_id = ?').all(poRecvId);
        var poAllReceived = true;
        poRecvItemsAfter.forEach(function(poi) { if (Number(poi.qty_received) < Number(poi.qty_ordered)) poAllReceived = false; });
        db.prepare('UPDATE purchase_orders SET status = ?, received_at = datetime(\'now\') WHERE id = ?').run(poAllReceived ? 'received' : 'partial', poRecvId);
        if (poRecvKey) db.prepare('INSERT OR IGNORE INTO inventory_idempotency (id, store_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, datetime(\'now\'))').run(poRecvKey, poRecvStoreId, 'purchase_receive', poRecvId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch(e2){}
        throw e;
      }
      return json(res, 200, { purchase_order: db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(poRecvId), items: poRecvItemsAfter });
    }

    // ---------- 3) TRANSFER ORDERS ----------
    if (method === 'POST' && urlPath === '/api/ecosystem/transfer-orders') {
      var toFromId = String(body.from_store_id || '');
      var toToId = String(body.to_store_id || '');
      if (!toFromId || !toToId || toFromId === toToId) {
        return json(res, 400, { error: 'from_store_id and a different to_store_id are required.' });
      }
      var toFromStore = switchToStoreOwner(toFromId);
      if (!toFromStore) return json(res, 404, { error: 'Source store not found.' });
      if (requireStoreOwner(res, user, toFromStore)) return null;
      var toToStoreMeta = getStore(toToId);
      if (!toToStoreMeta) return json(res, 404, { error: 'Destination store not found.' });
      if (String(toToStoreMeta.owner_id || '') !== String(toFromStore.owner_id || '')) {
        return json(res, 400, { error: 'Transfers are only allowed between your own stores.' });
      }
      var toItemsIn = Array.isArray(body.items) ? body.items : [];
if (!toItemsIn.length) return json(res, 400, { error: 'At least one item is required.' });
      if (toItemsIn.length > 200) return json(res, 400, { error: 'Too many items.' });
var toMerged = Object.create(null);
var toBad = false;
toItemsIn.forEach(function(it) {
  var q = Number(it && it.qty) || 0;
  var iid = String((it && it.item_id) || '');
if (!isFinite(q) || q < 0 || q > 1000000 || (q > 0 && !iid)) { toBad = true; return; }
  if (q === 0) return;
var toUnitCost = Number(it.unit_cost);
  if (!isFinite(toUnitCost) || toUnitCost < 0) toUnitCost = 0;
  if (toUnitCost > 100000000) toUnitCost = 100000000;
  if (!toMerged[iid]) toMerged[iid] = { item_id: iid, item_name: String(it.item_name || '').slice(0, 200), qty: 0, unit_cost: toUnitCost };
  toMerged[iid].qty += q;
});
if (toBad) return json(res, 400, { error: 'Each transfer item needs an item_id and a non-negative quantity.' });
toItemsIn = Object.keys(toMerged).map(function(k) { return toMerged[k]; });
if (!toItemsIn.length) return json(res, 400, { error: 'At least one item with a positive quantity is required.' });
var toId = 'to_' + generateId();
      db.prepare('INSERT INTO transfer_orders (id, from_store_id, to_store_id, status, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime(\'now\'))')
.run(toId, toFromId, toToId, 'pending', String(body.note || '').slice(0, 500), actorName);
      toItemsIn.forEach(function(it) {
        db.prepare('INSERT INTO transfer_order_items (id, transfer_id, item_id, item_name, qty, unit_cost) VALUES (?, ?, ?, ?, ?, ?)')
          .run('toi_' + generateId(), toId, String(it.item_id || ''), String(it.item_name || ''), Number(it.qty) || 0, Number(it.unit_cost) || 0);
      });
      return json(res, 200, {
        transfer_order: db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toId),
        items: db.prepare('SELECT * FROM transfer_order_items WHERE transfer_id = ?').all(toId)
      });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/transfer-orders$/))) {
      var toListStoreId = m[1];
      var toListStore = switchToStoreOwner(toListStoreId);
      if (!toListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, toListStore)) return null;
      var toRows = db.prepare('SELECT * FROM transfer_orders WHERE from_store_id = ? OR to_store_id = ? ORDER BY created_at DESC').all(toListStoreId, toListStoreId);
      return json(res, 200, { transfer_orders: toRows });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/transfer-orders\/([^/]+)\/dispatch$/))) {
      var toDispId = m[1];
      var toDispStoreId = qStoreId();
      var toDispStore = switchToStoreOwner(toDispStoreId);
      if (!toDispStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, toDispStore)) return null;
      var toDispRow = db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toDispId);
            if (!toDispRow || toDispRow.from_store_id !== toDispStoreId) return json(res, 404, { error: 'Transfer order not found.' });
      ensureInvIdem();
      var toDispReqId = String(body.request_id || '').trim().slice(0, 80);
      var toDispKey = toDispReqId ? 'to_disp|' + toDispId + '|' + toDispReqId : '';
      if (toDispKey) {
        var toDispDone = db.prepare('SELECT id FROM inventory_idempotency WHERE id = ?').get(toDispKey);
        if (toDispDone) return json(res, 200, { transfer_order: db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toDispId) });
      }
      if (toDispRow.status !== 'pending') return json(res, 400, { error: 'Only pending transfers can be dispatched.' });
      var toDispItems = db.prepare('SELECT * FROM transfer_order_items WHERE transfer_id = ?').all(toDispId);
      for (var di = 0; di < toDispItems.length; di++) {
        var srcItem = db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(toDispItems[di].item_id, toDispStoreId);
        var srcAvail = srcItem && Number(srcItem.stock_qty) >= 0 ? Number(srcItem.stock_qty) : 0;
var diQty = Number(toDispItems[di].qty);
if (!isFinite(diQty) || diQty <= 0) return json(res, 400, { error: 'Invalid quantity for item: ' + toDispItems[di].item_name });
if (!srcItem || srcAvail < diQty) {
          return json(res, 400, { error: 'Insufficient stock for item: ' + toDispItems[di].item_name, available: srcAvail });
        }
      }
      try {
        db.exec('BEGIN');
        toDispItems.forEach(function(it) {
          var toDispAdj = adjustStock(toDispStoreId, it.item_id, -Number(it.qty), 'transfer_dispatch', { refType: 'transfer_order', refId: toDispId, createdBy: actorName });
          if (!toDispAdj || toDispAdj.error) throw new Error('transfer_dispatch_adjust_failed');
        });
        db.prepare('UPDATE transfer_orders SET status = ?, dispatched_at = datetime(\'now\') WHERE id = ?').run('in_transit', toDispId);
        if (toDispKey) db.prepare('INSERT OR IGNORE INTO inventory_idempotency (id, store_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, datetime(\'now\'))').run(toDispKey, toDispStoreId, 'transfer_dispatch', toDispId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch(e2){}
        throw e;
      }
      return json(res, 200, { transfer_order: db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toDispId) });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/transfer-orders\/([^/]+)\/receive$/))) {
      var toRecvId = m[1];
      var toRecvStoreId = qStoreId();
      var toRecvStore = switchToStoreOwner(toRecvStoreId);
      if (!toRecvStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, toRecvStore)) return null;
      var toRecvRow = db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toRecvId);
           if (!toRecvRow || toRecvRow.to_store_id !== toRecvStoreId) return json(res, 404, { error: 'Transfer order not found.' });
      ensureInvIdem();
      var toRecvReqId = String(body.request_id || '').trim().slice(0, 80);
      var toRecvKey = toRecvReqId ? 'to_recv|' + toRecvId + '|' + toRecvReqId : '';
      if (toRecvKey) {
        var toRecvDone = db.prepare('SELECT id FROM inventory_idempotency WHERE id = ?').get(toRecvKey);
        if (toRecvDone) return json(res, 200, { transfer_order: db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toRecvId), warnings: [] });
      }
      if (toRecvRow.status !== 'in_transit') return json(res, 400, { error: 'Only in-transit transfers can be received.' });
      var toRecvItems = db.prepare('SELECT * FROM transfer_order_items WHERE transfer_id = ?').all(toRecvId);
     var toMissing = [];
toRecvItems.forEach(function(it) {
  var chk = db.prepare('SELECT id FROM menu_items WHERE store_id = ? AND lower(name) = lower(?)').get(toRecvStoreId, it.item_name);
  if (!chk) toMissing.push(it.item_name);
});
if (toMissing.length) {
  return json(res, 400, { error: 'Destination store has no item named: ' + toMissing.join(', ') + '. Add the item first, then receive the transfer.' });
}
      var toRecvNotes = [];
      try {
        db.exec('BEGIN');
        toRecvItems.forEach(function(it) {
          var destItem = db.prepare('SELECT * FROM menu_items WHERE store_id = ? AND lower(name) = lower(?)').get(toRecvStoreId, it.item_name);
          if (destItem) {
            var toRecvAdj = adjustStock(toRecvStoreId, destItem.id, Number(it.qty), 'transfer_receive', { refType: 'transfer_order', refId: toRecvId, createdBy: actorName, allowNegative: true });
            if (!toRecvAdj || toRecvAdj.error) throw new Error('transfer_receive_adjust_failed');
          } else {
            toRecvNotes.push('No matching item named "' + it.item_name + '" in destination store — add it manually and adjust stock.');
          }
        });
        db.prepare('UPDATE transfer_orders SET status = ?, received_at = datetime(\'now\') WHERE id = ?').run('received', toRecvId);
        if (toRecvKey) db.prepare('INSERT OR IGNORE INTO inventory_idempotency (id, store_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, datetime(\'now\'))').run(toRecvKey, toRecvStoreId, 'transfer_receive', toRecvId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch(e2){}
        throw e;
      }
      return json(res, 200, { transfer_order: db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toRecvId), warnings: toRecvNotes });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/transfer-orders\/([^/]+)\/cancel$/))) {
      var toCancelId = m[1];
      var toCancelStoreId = qStoreId();
      var toCancelStore = switchToStoreOwner(toCancelStoreId);
      if (!toCancelStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, toCancelStore)) return null;
      var toCancelRow = db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toCancelId);
      if (!toCancelRow) return json(res, 404, { error: 'Transfer order not found.' });
      if (toCancelRow.status !== 'pending') return json(res, 400, { error: 'Only pending transfers can be cancelled.' });
      db.prepare('UPDATE transfer_orders SET status = ? WHERE id = ?').run('cancelled', toCancelId);
      return json(res, 200, { transfer_order: db.prepare('SELECT * FROM transfer_orders WHERE id = ?').get(toCancelId) });
    }

    // ---------- 4) INVENTORY COUNTS ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/inventory-counts$/))) {
      var icStoreId = m[1];
      var icStore = switchToStoreOwner(icStoreId);
      if (!icStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, icStore)) return null;
      var icId = 'ic_' + generateId();
      db.prepare('INSERT INTO inventory_counts (id, store_id, status, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))')
       .run(icId, icStoreId, 'draft', String(body.note || '').slice(0, 500), actorName);
var icExplicitIds = Array.isArray(body.item_ids) ? body.item_ids.slice(0, 1000) : null;
      var icItemsSrc = icExplicitIds && icExplicitIds.length
        ? icExplicitIds.map(function(id) { return db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(String(id), icStoreId); }).filter(Boolean)
        : db.prepare('SELECT * FROM menu_items WHERE store_id = ? AND stock_qty >= 0').all(icStoreId);
      icItemsSrc.forEach(function(it) {
        var exp = Number(it.stock_qty) >= 0 ? Number(it.stock_qty) : 0;
        db.prepare('INSERT INTO inventory_count_items (id, count_id, item_id, item_name, expected_qty, counted_qty, variance) VALUES (?, ?, ?, ?, ?, ?, 0)')
          .run('ici_' + generateId(), icId, it.id, it.name, exp, exp);
      });
      return json(res, 200, {
        inventory_count: db.prepare('SELECT * FROM inventory_counts WHERE id = ?').get(icId),
        items: db.prepare('SELECT * FROM inventory_count_items WHERE count_id = ?').all(icId)
      });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/inventory-counts$/))) {
      var icListStoreId = m[1];
      var icListStore = switchToStoreOwner(icListStoreId);
      if (!icListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, icListStore)) return null;
      var icRows = db.prepare('SELECT * FROM inventory_counts WHERE store_id = ? ORDER BY created_at DESC').all(icListStoreId);
      return json(res, 200, { inventory_counts: icRows });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/inventory-counts\/([^/]+)$/))) {
      var icGetId = m[1];
      var icGetStoreId = qStoreId();
      var icGetStore = switchToStoreOwner(icGetStoreId);
      if (!icGetStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, icGetStore)) return null;
      var icGet = db.prepare('SELECT * FROM inventory_counts WHERE id = ? AND store_id = ?').get(icGetId, icGetStoreId);
      if (!icGet) return json(res, 404, { error: 'Inventory count not found.' });
      return json(res, 200, { inventory_count: icGet, items: db.prepare('SELECT * FROM inventory_count_items WHERE count_id = ?').all(icGetId) });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/inventory-counts\/([^/]+)\/submit$/))) {
      var icSubId = m[1];
      var icSubStoreId = qStoreId();
      var icSubStore = switchToStoreOwner(icSubStoreId);
      if (!icSubStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, icSubStore)) return null;
      var icSubRow = db.prepare('SELECT * FROM inventory_counts WHERE id = ? AND store_id = ?').get(icSubId, icSubStoreId);
      if (!icSubRow) return json(res, 404, { error: 'Inventory count not found.' });
      if (icSubRow.status === 'finalized' || icSubRow.status === 'cancelled') {
        return json(res, 400, { error: 'Cannot submit a ' + icSubRow.status + ' count.' });
      }
var icSubItems = Array.isArray(body.items) ? body.items.slice(0, 2000) : [];
      icSubItems.forEach(function(it) {
        var row = db.prepare('SELECT * FROM inventory_count_items WHERE count_id = ? AND item_id = ?').get(icSubId, it.item_id);
        if (row) {
         var counted = Number(it.counted_qty);
if (!isFinite(counted) || counted < 0) counted = 0;
         if (counted > 100000000) counted = 100000000;
          db.prepare('UPDATE inventory_count_items SET counted_qty = ?, variance = ? WHERE id = ?').run(counted, counted - Number(row.expected_qty), row.id);
        }
      });
      db.prepare('UPDATE inventory_counts SET status = ?, submitted_at = datetime(\'now\') WHERE id = ?').run('submitted', icSubId);
      return json(res, 200, { inventory_count: db.prepare('SELECT * FROM inventory_counts WHERE id = ?').get(icSubId), items: db.prepare('SELECT * FROM inventory_count_items WHERE count_id = ?').all(icSubId) });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/inventory-counts\/([^/]+)\/finalize$/))) {
      var icFinId = m[1];
      var icFinStoreId = qStoreId();
      var icFinStore = switchToStoreOwner(icFinStoreId);
      if (!icFinStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, icFinStore)) return null;
            var icFinRow = db.prepare('SELECT * FROM inventory_counts WHERE id = ? AND store_id = ?').get(icFinId, icFinStoreId);
      if (!icFinRow) return json(res, 404, { error: 'Inventory count not found.' });
      ensureInvIdem();
      var icFinReqId = String(body.request_id || '').trim().slice(0, 80);
      var icFinKey = icFinReqId ? 'ic_fin|' + icFinId + '|' + icFinReqId : '';
      if (icFinKey) {
        var icFinDone = db.prepare('SELECT id FROM inventory_idempotency WHERE id = ?').get(icFinKey);
        if (icFinDone) return json(res, 200, { inventory_count: db.prepare('SELECT * FROM inventory_counts WHERE id = ?').get(icFinId) });
      }
      if (icFinRow.status !== 'submitted') return json(res, 400, { error: 'Only submitted counts can be finalized.' });
      try {
        db.exec('BEGIN');
        var icFinItems = db.prepare('SELECT * FROM inventory_count_items WHERE count_id = ?').all(icFinId);
        icFinItems.forEach(function(it) {
          if (Number(it.variance) !== 0) {
            var icFinAdj = adjustStock(icFinStoreId, it.item_id, Number(it.variance), 'count_adjustment', {
              refType: 'inventory_count', refId: icFinId, createdBy: actorName, reason: 'Physical count adjustment', allowNegative: true
            });
            if (!icFinAdj || icFinAdj.error) throw new Error('count_adjustment_failed');
          }
        });
        db.prepare('UPDATE inventory_counts SET status = ?, finalized_at = datetime(\'now\') WHERE id = ?').run('finalized', icFinId);
        if (icFinKey) db.prepare('INSERT OR IGNORE INTO inventory_idempotency (id, store_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, datetime(\'now\'))').run(icFinKey, icFinStoreId, 'inventory_count_finalize', icFinId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch(e2){}
        throw e;
      }
      return json(res, 200, { inventory_count: db.prepare('SELECT * FROM inventory_counts WHERE id = ?').get(icFinId) });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/inventory-counts\/([^/]+)\/cancel$/))) {
      var icCanId = m[1];
      var icCanStoreId = qStoreId();
      var icCanStore = switchToStoreOwner(icCanStoreId);
      if (!icCanStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, icCanStore)) return null;
      var icCanRow = db.prepare('SELECT * FROM inventory_counts WHERE id = ? AND store_id = ?').get(icCanId, icCanStoreId);
      if (!icCanRow) return json(res, 404, { error: 'Inventory count not found.' });
      if (icCanRow.status === 'finalized') return json(res, 400, { error: 'Cannot cancel a finalized count.' });
      db.prepare('UPDATE inventory_counts SET status = ? WHERE id = ?').run('cancelled', icCanId);
      return json(res, 200, { inventory_count: db.prepare('SELECT * FROM inventory_counts WHERE id = ?').get(icCanId) });
    }

    // ---------- 5) PRODUCTION ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/production-recipes$/))) {
      var prStoreId = m[1];
      var prStore = switchToStoreOwner(prStoreId);
      if (!prStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, prStore)) return null;
      var prIngredients = Array.isArray(body.ingredients) ? body.ingredients : [];
if (!body.output_item_id || !prIngredients.length) return json(res, 400, { error: 'output_item_id and ingredients are required.' });
      if (prIngredients.length > 100) return json(res, 400, { error: 'Too many ingredients.' });
      var prYield = Number(body.yield_qty) || 1;
      if (!isFinite(prYield) || prYield <= 0 || prYield > 1000000) return json(res, 400, { error: 'Invalid yield_qty.' });
      if (!db.prepare('SELECT id FROM menu_items WHERE id = ? AND store_id = ?').get(String(body.output_item_id), prStoreId)) return json(res, 404, { error: 'Output item not found.' });
      var prCleanIngredients = [];
      for (var pci = 0; pci < prIngredients.length; pci++) {
        var pcIng = prIngredients[pci] || {};
        var pcQty = Number(pcIng.qty);
        var pcItemId = String(pcIng.item_id || '');
        if (!isFinite(pcQty) || pcQty < 0 || pcQty > 1000000 || (pcQty > 0 && !pcItemId)) return json(res, 400, { error: 'Each ingredient needs an item_id and a non-negative quantity.' });
        if (pcQty === 0) continue;
        prCleanIngredients.push({ item_id: pcItemId.slice(0, 60), item_name: String(pcIng.item_name || '').slice(0, 200), qty: pcQty });
      }
      if (!prCleanIngredients.length) return json(res, 400, { error: 'At least one ingredient with a positive quantity is required.' });
      var prId = 'pr_' + generateId();
      db.prepare('INSERT INTO production_recipes (id, store_id, output_item_id, output_item_name, yield_qty, ingredients_json, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime(\'now\'))')
.run(prId, prStoreId, String(body.output_item_id).slice(0, 60), String(body.output_item_name || '').slice(0, 200), prYield, JSON.stringify(prCleanIngredients));
      return json(res, 200, { recipe: db.prepare('SELECT * FROM production_recipes WHERE id = ?').get(prId) });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/production-recipes$/))) {
      var prListStoreId = m[1];
      var prListStore = switchToStoreOwner(prListStoreId);
      if (!prListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, prListStore)) return null;
      var prRows = db.prepare('SELECT * FROM production_recipes WHERE store_id = ? ORDER BY created_at DESC').all(prListStoreId);
      prRows.forEach(function(r) { r.ingredients = safeJson(r.ingredients_json, []); });
      return json(res, 200, { recipes: prRows });
    }

    if (method === 'DELETE' && (m = urlPath.match(/^\/api\/ecosystem\/production-recipes\/([^/]+)$/))) {
      var prDelId = m[1];
      var prDelStoreId = qStoreId();
      var prDelStore = switchToStoreOwner(prDelStoreId);
      if (!prDelStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, prDelStore)) return null;
      db.prepare('DELETE FROM production_recipes WHERE id = ? AND store_id = ?').run(prDelId, prDelStoreId);
      return json(res, 200, { success: true });
    }

    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/production-orders$/))) {
      var proStoreId = m[1];
      var proStore = switchToStoreOwner(proStoreId);
      if (!proStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, proStore)) return null;
      ensureInvIdem();
      var proReqId = String(body.request_id || '').trim().slice(0, 80);
      var proKey = proReqId ? 'pro|' + proStoreId + '|' + proReqId : '';
      if (proKey) {
        var proDone = db.prepare('SELECT ref_id FROM inventory_idempotency WHERE id = ?').get(proKey);
        if (proDone && proDone.ref_id) return json(res, 200, { production_order: db.prepare('SELECT * FROM production_orders WHERE id = ? AND store_id = ?').get(proDone.ref_id, proStoreId) });
      }
var proQty = Number(body.qty_produced);
if (!isFinite(proQty)) proQty = 0;
if (!isFinite(proQty) || proQty <= 0 || proQty > 1000000) return json(res, 400, { error: 'qty_produced must be greater than 0 and at most 1000000.' });
      var proOutputId = String(body.output_item_id || '');
var proOutputName = String(body.output_item_name || '').slice(0, 200);
var proIngredients = Array.isArray(body.ingredients) ? body.ingredients.slice(0, 100) : null;
      var proRecipeId = body.recipe_id ? String(body.recipe_id) : '';
      if (!proIngredients && proRecipeId) {
        var proRecipe = db.prepare('SELECT * FROM production_recipes WHERE id = ? AND store_id = ?').get(proRecipeId, proStoreId);
        if (!proRecipe) return json(res, 404, { error: 'Recipe not found.' });
        var proScale = proQty / (Number(proRecipe.yield_qty) || 1);
        proIngredients = safeJson(proRecipe.ingredients_json, []).map(function(ing) {
          return { item_id: ing.item_id, item_name: ing.item_name, qty: (Number(ing.qty) || 0) * proScale };
        });
        if (!proOutputId) proOutputId = proRecipe.output_item_id;
        if (!proOutputName) proOutputName = proRecipe.output_item_name;
      }
      if (!proIngredients || !proIngredients.length || !proOutputId) {
        return json(res, 400, { error: 'output_item_id and ingredients (or recipe_id) are required.' });
      }
var proMerged = Object.create(null);
var proBad = false;
proIngredients.forEach(function(ing) {
  var q = Number(ing && ing.qty) || 0;
  var iid = String((ing && ing.item_id) || '');
if (!isFinite(q) || q < 0 || q > 1000000 || (q > 0 && !iid)) { proBad = true; return; }
  if (q === 0) return;
if (!proMerged[iid]) proMerged[iid] = { item_id: iid, item_name: String(ing.item_name || '').slice(0, 200), qty: 0 };
  proMerged[iid].qty += q;
});
if (proBad) return json(res, 400, { error: 'Each ingredient needs an item_id and a non-negative quantity.' });
proIngredients = Object.keys(proMerged).map(function(k) { return proMerged[k]; });
if (!proIngredients.length) return json(res, 400, { error: 'At least one ingredient with a positive quantity is required.' });
if (!db.prepare('SELECT id FROM menu_items WHERE id = ? AND store_id = ?').get(proOutputId, proStoreId)) {
  return json(res, 404, { error: 'Output item not found.' });
}
for (var pi = 0; pi < proIngredients.length; pi++) {
        var ingRow = db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(proIngredients[pi].item_id, proStoreId);
        var ingAvail = ingRow && Number(ingRow.stock_qty) >= 0 ? Number(ingRow.stock_qty) : 0;
        if (!ingRow || ingAvail < Number(proIngredients[pi].qty)) {
          return json(res, 400, { error: 'Insufficient stock for ingredient: ' + (proIngredients[pi].item_name || proIngredients[pi].item_id), available: ingAvail });
        }
      }
      var proId = 'pro_' + generateId();
      var proTotalCost = 0;
      try {
        db.exec('BEGIN');
        proIngredients.forEach(function(ing) {
          var ingRow2 = db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(ing.item_id, proStoreId);
          proTotalCost += (ingRow2 ? Number(ingRow2.cost_price) || 0 : 0) * Number(ing.qty);
          var proConsumeAdj = adjustStock(proStoreId, ing.item_id, -Number(ing.qty), 'production_consume', { refType: 'production_order', refId: proId, createdBy: actorName });
          if (!proConsumeAdj || proConsumeAdj.error) throw new Error('production_consume_adjust_failed');
        });
        var proOutputAdj = adjustStock(proStoreId, proOutputId, proQty, 'production_output', { refType: 'production_order', refId: proId, createdBy: actorName, allowNegative: true });
        if (!proOutputAdj || proOutputAdj.error) throw new Error('production_output_adjust_failed');
        if (proTotalCost > 0) {
          db.prepare('UPDATE menu_items SET cost_price = ? WHERE id = ? AND store_id = ?').run(Number((proTotalCost / proQty).toFixed(4)), proOutputId, proStoreId);
        }
        db.prepare('INSERT INTO production_orders (id, store_id, recipe_id, output_item_id, output_item_name, qty_produced, ingredients_json, total_cost, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
          .run(proId, proStoreId, proRecipeId, proOutputId, proOutputName, proQty, JSON.stringify(proIngredients), proTotalCost, actorName);
        if (proKey) db.prepare('INSERT OR IGNORE INTO inventory_idempotency (id, store_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, datetime(\'now\'))').run(proKey, proStoreId, 'production_order', proId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch(e2){}
        throw e;
      }
      return json(res, 200, { production_order: db.prepare('SELECT * FROM production_orders WHERE id = ?').get(proId) });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/production-orders$/))) {
      var proListStoreId = m[1];
      var proListStore = switchToStoreOwner(proListStoreId);
      if (!proListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, proListStore)) return null;
      var proRows = db.prepare('SELECT * FROM production_orders WHERE store_id = ? ORDER BY created_at DESC').all(proListStoreId);
      return json(res, 200, { production_orders: proRows });
    }

    // ---------- 6) COST / VALUATION ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/items\/([^/]+)\/cost$/))) {
      var cpItemId = m[1];
      var cpStoreId = qStoreId();
      var cpStore = switchToStoreOwner(cpStoreId);
      if (!cpStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, cpStore)) return null;
      var cpCost = Number(body.cost_price);
      if (!isFinite(cpCost) || cpCost < 0) return json(res, 400, { error: 'Valid cost_price is required.' });
      db.prepare('UPDATE menu_items SET cost_price = ? WHERE id = ? AND store_id = ?').run(cpCost, cpItemId, cpStoreId);
      return json(res, 200, { item: db.prepare('SELECT * FROM menu_items WHERE id = ?').get(cpItemId) });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/inventory-valuation$/))) {
      var ivStoreId = m[1];
      var ivStore = switchToStoreOwner(ivStoreId);
      if (!ivStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, ivStore)) return null;
      var ivAll = db.prepare('SELECT * FROM menu_items WHERE store_id = ?').all(ivStoreId);
      var ivTracked = [], ivUntracked = [], ivTotalValue = 0, ivTotalQty = 0;
      ivAll.forEach(function(it) {
        var qty = Number(it.stock_qty);
        var cost = Number(it.cost_price) || 0;
        if (qty >= 0) {
          var value = qty * cost;
          ivTotalValue += value; ivTotalQty += qty;
          ivTracked.push({ id: it.id, name: it.name, stock_qty: qty, cost_price: cost, value: value });
        } else {
          ivUntracked.push({ id: it.id, name: it.name, cost_price: cost });
        }
      });
      return json(res, 200, {
        tracked_items: ivTracked, untracked_items: ivUntracked,
        total_value: Number(ivTotalValue.toFixed(2)), total_qty: ivTotalQty, total_tracked_items: ivTracked.length
      });
    }

    // ---------- 7) LABEL PRINTING ----------
    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/items\/([^/]+)\/label$/))) {
      var lblItemId = m[1];
      var lblStoreId = qStoreId();
     var lblSize = Math.min(1024, Math.max(64, parseInt(invQuery.get('size'), 10) || 200));
      var lblStore = switchToStoreOwner(lblStoreId);
      if (!lblStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, lblStore)) return null;
      var lblItem = db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(lblItemId, lblStoreId);
      if (!lblItem) return json(res, 404, { error: 'Item not found.' });
      if (!QRCode) return json(res, 500, { error: 'QR library not available on server.' });
      var lblPayload = lblItem.barcode && lblItem.barcode.trim() ? lblItem.barcode.trim() : lblItem.id;
      return new Promise(function(resolve) {
        QRCode.toBuffer(lblPayload, { width: lblSize, margin: 1 }, function(err, buf) {
          if (err) { json(res, 500, { error: 'Label generation failed.' }); return resolve(null); }
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          res.end(buf);
          resolve(null);
        });
      });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/labels$/))) {
      var blkStoreId = m[1];
      var blkIds = (invQuery.get('ids') || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
      var blkStore = switchToStoreOwner(blkStoreId);
      if (!blkStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, blkStore)) return null;
     if (!blkIds.length) return json(res, 400, { error: 'ids query param is required.' });
blkIds = blkIds.slice(0, 100);
      if (!QRCode) return json(res, 500, { error: 'QR library not available on server.' });
      var blkItems = blkIds.map(function(id) { return db.prepare('SELECT * FROM menu_items WHERE id = ? AND store_id = ?').get(id, blkStoreId); }).filter(Boolean);
      return Promise.all(blkItems.map(function(it) {
        var payload = it.barcode && it.barcode.trim() ? it.barcode.trim() : it.id;
        return QRCode.toDataURL(payload, { width: 200, margin: 1 }).then(function(dataUrl) {
          return { id: it.id, name: it.name, price: it.price, barcode: it.barcode || it.id, qr_data_url: dataUrl };
        }).catch(function() {
          return { id: it.id, name: it.name, price: it.price, barcode: it.barcode || it.id, qr_data_url: null };
        });
      })).then(function(results) {
        return json(res, 200, { items: results });
      });
    }

    // ---------- 8) STAFF ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/staff$/))) {
      var stfStoreId = m[1];
      var stfStore = switchToStoreOwner(stfStoreId);
      if (!stfStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, stfStore)) return null;
      if (!body.name) return json(res, 400, { error: 'name is required.' });
      var stfId = 'stf_' + generateId();
      db.prepare('INSERT INTO staff_members (id, store_id, name, role, phone, email, salary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
.run(stfId, stfStoreId, String(body.name).trim().slice(0, 200), String(body.role || 'staff').slice(0, 60), String(body.phone || '').slice(0, 40), String(body.email || '').slice(0, 200), Math.min(100000000, Math.max(0, Number(body.salary) || 0)), 'active');
      return json(res, 200, { staff: db.prepare('SELECT * FROM staff_members WHERE id = ?').get(stfId) });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/staff$/))) {
      var stfListStoreId = m[1];
      var stfListStore = switchToStoreOwner(stfListStoreId);
      if (!stfListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, stfListStore)) return null;
      var stfRows = db.prepare('SELECT * FROM staff_members WHERE store_id = ? ORDER BY created_at DESC').all(stfListStoreId);
      return json(res, 200, { staff: stfRows });
    }

    if (method === 'PATCH' && (m = urlPath.match(/^\/api\/ecosystem\/staff\/([^/]+)$/))) {
      var stfPatchId = m[1];
      var stfPatchStoreId = qStoreId();
      var stfPatchStore = switchToStoreOwner(stfPatchStoreId);
      if (!stfPatchStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, stfPatchStore)) return null;
      var stfPatchRow = db.prepare('SELECT * FROM staff_members WHERE id = ? AND store_id = ?').get(stfPatchId, stfPatchStoreId);
      if (!stfPatchRow) return json(res, 404, { error: 'Staff member not found.' });
      db.prepare('UPDATE staff_members SET name = ?, role = ?, phone = ?, email = ?, salary = ?, status = ? WHERE id = ?').run(
body.name != null ? (String(body.name).trim().slice(0, 200) || stfPatchRow.name) : stfPatchRow.name,
body.role != null ? String(body.role).slice(0, 60) : stfPatchRow.role,
body.phone != null ? String(body.phone).slice(0, 40) : stfPatchRow.phone,
        body.email != null ? String(body.email).slice(0, 200) : stfPatchRow.email,
body.salary != null ? Math.min(100000000, Math.max(0, Number(body.salary) || 0)) : stfPatchRow.salary,
body.status != null ? String(body.status).trim().slice(0, 30) : stfPatchRow.status,
        stfPatchId
      );
      return json(res, 200, { staff: db.prepare('SELECT * FROM staff_members WHERE id = ?').get(stfPatchId) });
    }

    if (method === 'DELETE' && (m = urlPath.match(/^\/api\/ecosystem\/staff\/([^/]+)$/))) {
      var stfDelId = m[1];
      var stfDelStoreId = qStoreId();
      var stfDelStore = switchToStoreOwner(stfDelStoreId);
      if (!stfDelStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, stfDelStore)) return null;
      db.prepare('DELETE FROM staff_members WHERE id = ? AND store_id = ?').run(stfDelId, stfDelStoreId);
      return json(res, 200, { success: true });
    }

    // ---------- 9) EXPENSES ----------
    if (method === 'POST' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/expenses$/))) {
      var expStoreId = m[1];
      var expStore = switchToStoreOwner(expStoreId);
      if (!expStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, expStore)) return null;
      var expAmount = Number(body.amount);
if (!body.title || !isFinite(expAmount) || expAmount <= 0 || expAmount > 100000000) {
        return json(res, 400, { error: 'title and a positive amount are required.' });
      }
      var expId = 'exp_' + generateId();
      db.prepare('INSERT INTO business_expenses (id, store_id, title, category, amount, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
       .run(expId, expStoreId, String(body.title).trim().slice(0, 200), String(body.category || 'general').slice(0, 60), expAmount, String(body.note || '').slice(0, 1000), actorName);
      return json(res, 200, { expense: db.prepare('SELECT * FROM business_expenses WHERE id = ?').get(expId) });
    }

    if (method === 'GET' && (m = urlPath.match(/^\/api\/ecosystem\/stores\/([^/]+)\/expenses$/))) {
      var expListStoreId = m[1];
      var expListStore = switchToStoreOwner(expListStoreId);
      if (!expListStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, expListStore)) return null;
      var expCategory = invQuery.get('category') || '';
      var expRows = expCategory
        ? db.prepare('SELECT * FROM business_expenses WHERE store_id = ? AND category = ? ORDER BY created_at DESC').all(expListStoreId, expCategory)
        : db.prepare('SELECT * FROM business_expenses WHERE store_id = ? ORDER BY created_at DESC').all(expListStoreId);
      var expTotal = 0; expRows.forEach(function(e) { expTotal += Number(e.amount) || 0; });
      return json(res, 200, { expenses: expRows, total: Number(expTotal.toFixed(2)) });
    }

    if (method === 'DELETE' && (m = urlPath.match(/^\/api\/ecosystem\/expenses\/([^/]+)$/))) {
      var expDelId = m[1];
      var expDelStoreId = qStoreId();
      var expDelStore = switchToStoreOwner(expDelStoreId);
      if (!expDelStore) return json(res, 404, { error: 'Store not found.' });
      if (requireStoreOwner(res, user, expDelStore)) return null;
      db.prepare('DELETE FROM business_expenses WHERE id = ? AND store_id = ?').run(expDelId, expDelStoreId);
      return json(res, 200, { success: true });
    }
    return null;
  }).catch(function(err) {
    console.error('Ecosystem API error:', err && err.message);
    return json(res, 500, { error: 'Internal server error.' });
  }).finally(function() {
    if (db) { try { db.close(); } catch(e){} }
  });
}

module.exports = { handleEcosystem };
