const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const PORT = Number(process.env.PORT) || 3000;
const APP_PIN = process.env.APP_PIN || '2026-Kariuki';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = path.join(PUBLIC_DIR, 'uploads');
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'queue.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

if (!fs.existsSync(DB_FILE)) {
  fs.writeFileSync(DB_FILE, JSON.stringify({ posts: [], updatedAt: null }, null, 2));
}

const sessions = new Map();

function readDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return { posts: [], updatedAt: null };
  }
}

function writeDb(data) {
  data.updatedAt = new Date().toISOString();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function signToken(token) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
}

function isAuthenticated(req) {
  const raw = parseCookies(req).kk_session || '';
  const [token, sig] = raw.split('.');
  if (!token || !sig) return false;
  const expected = signToken(token);
  if (sig.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  const expiresAt = sessions.get(token);
  return typeof expiresAt === 'number' && expiresAt > Date.now();
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    ...extraHeaders
  });
  res.end(body);
}

function readBody(req, limitBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        req.destroy();
        return reject(new Error('Request body too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseBulkCaptions(rawText) {
  return String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line, index) => {
      const parts = line.split('|').map((p) => p.trim());
      return {
        index: index + 1,
        caption: parts[0],
        matchedFilename: parts[1] || null
      };
    });
}

function saveBase64Image(fileObj) {
  if (!fileObj || !fileObj.dataUrl || !fileObj.name) return null;
  const match = String(fileObj.dataUrl).match(/^data:(image\/(jpeg|png|webp|gif));base64,(.+)$/i);
  if (!match) return null;
  const buf = Buffer.from(match[3], 'base64');
  if (buf.length > 8 * 1024 * 1024) return null;
  const safeName = path.basename(fileObj.name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const finalName = `${Date.now()}-${Math.floor(Math.random() * 10000)}-${safeName}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, finalName), buf);
  return { url: `/uploads/${finalName}`, originalName: fileObj.name };
}

function computeSchedule({ items, startIso, gapMinutes, activeStartHour, activeEndHour, skipWeekends, platforms }) {
  const gapMs = Math.max(1, Number(gapMinutes) || 60) * 60 * 1000;
  const startHour = Number.isFinite(Number(activeStartHour)) ? Number(activeStartHour) : 0;
  const endHour = Number.isFinite(Number(activeEndHour)) ? Number(activeEndHour) : 24;
  let cursor = new Date(startIso);
  if (Number.isNaN(cursor.getTime())) {
    cursor = new Date(Date.now() + 15 * 60 * 1000);
  }

  const scheduled = [];
  for (let i = 0; i < items.length; i++) {
    if (i > 0) cursor = new Date(cursor.getTime() + gapMs);
    let safety = 0;
    while (safety < 5000) {
      const hour = cursor.getHours();
      const day = cursor.getDay();
      const isWeekend = skipWeekends && (day === 0 || day === 6);
      const outsideWindow = startHour < endHour ? (hour < startHour || hour >= endHour) : false;
      if (!isWeekend && !outsideWindow) break;
      cursor = new Date(cursor.getTime() + 15 * 60 * 1000);
      safety++;
    }
    const item = items[i];
    scheduled.push({
      id: crypto.randomUUID(),
      order: i + 1,
      caption: item.caption,
      imageUrl: item.imageUrl || null,
      originalImageName: item.originalImageName || null,
      platforms: Array.isArray(platforms) && platforms.length ? platforms : ['Facebook', 'Instagram'],
      scheduledFor: cursor.toISOString(),
      status: 'SCHEDULED',
      publishedAt: null
    });
  }
  return scheduled;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      return sendJson(res, 200, { authenticated: isAuthenticated(req) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.pin || String(body.pin) !== APP_PIN) {
        return sendJson(res, 401, { error: 'Invalid access PIN' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, Date.now() + 7 * 24 * 60 * 60 * 1000);
      const signed = `${token}.${signToken(token)}`;
      const cookie = `kk_session=${encodeURIComponent(signed)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 60 * 60}`;
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const raw = parseCookies(req).kk_session || '';
      const [token] = raw.split('.');
      if (token) sessions.delete(token);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'kk_session=; HttpOnly; Path=/; Max-Age=0' });
    }

    if (pathname.startsWith('/api/posts')) {
      if (!isAuthenticated(req)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      if (req.method === 'GET' && pathname === '/api/posts') {
        return sendJson(res, 200, readDb());
      }

      if (req.method === 'POST' && pathname === '/api/posts/bulk-schedule') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const parsedCaptions = parseBulkCaptions(body.captionsText);
        if (!parsedCaptions.length) {
          return sendJson(res, 400, { error: 'Please paste at least one caption line.' });
        }

        const savedImages = [];
        const fileByOriginal = new Map();
        const incomingImages = Array.isArray(body.images) ? body.images.slice(0, 60) : [];
        for (const imgObj of incomingImages) {
          const saved = saveBase64Image(imgObj);
          if (saved) {
            savedImages.push(saved);
            fileByOriginal.set(saved.originalName.toLowerCase(), saved);
          }
        }

        const items = parsedCaptions.map((entry, idx) => {
          let chosen = null;
          if (entry.matchedFilename && fileByOriginal.has(entry.matchedFilename.toLowerCase())) {
            chosen = fileByOriginal.get(entry.matchedFilename.toLowerCase());
          } else if (savedImages[idx]) {
            chosen = savedImages[idx];
          }
          return {
            caption: entry.caption,
            imageUrl: chosen ? chosen.url : null,
            originalImageName: chosen ? chosen.originalName : null
          };
        });

        const newPosts = computeSchedule({
          items,
          startIso: body.startTime,
          gapMinutes: body.gapMinutes,
          activeStartHour: body.activeStartHour,
          activeEndHour: body.activeEndHour,
          skipWeekends: Boolean(body.skipWeekends),
          platforms: body.platforms
        });

        const db = readDb();
        db.posts = [...db.posts, ...newPosts];
        writeDb(db);

        return sendJson(res, 201, {
          created: newPosts.length,
          firstPostAt: newPosts[0]?.scheduledFor || null,
          lastPostAt: newPosts[newPosts.length - 1]?.scheduledFor || null,
          posts: db.posts
        });
      }

      if (req.method === 'POST' && pathname === '/api/posts/clear-all') {
        const db = readDb();
        db.posts = [];
        writeDb(db);
        return sendJson(res, 200, { ok: true, posts: [] });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/posts/')) {
        const id = decodeURIComponent(pathname.replace('/api/posts/', ''));
        const db = readDb();
        db.posts = db.posts.filter((p) => p.id !== id);
        writeDb(db);
        return sendJson(res, 200, { ok: true, posts: db.posts });
      }
    }

    if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
      const safeRel = path.basename(pathname);
      const target = path.join(UPLOAD_DIR, safeRel);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        return fs.createReadStream(target).pipe(res);
      }
    }

    const indexPath = path.join(PUBLIC_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(indexPath).pipe(res);
  } catch (err) {
    return sendJson(res, 400, { error: err.message || 'Request failed' });
  }
});

// Background 60s worker hook
setInterval(() => {
  try {
    const db = readDb();
    const now = Date.now();
    let changed = false;
    for (const post of db.posts) {
      if (post.status === 'SCHEDULED' && new Date(post.scheduledFor).getTime() <= now) {
        post.status = 'READY_TO_PUBLISH';
        post.publishedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) writeDb(db);
  } catch (err) {
    console.error('Worker error:', err.message);
  }
}, 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`social.kingkariuki.com listening on port ${PORT}`);
});
