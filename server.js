'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'tasks.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Serialize reads/writes to data/tasks.json so concurrent API calls never overwrite each other.
let writeQueue = Promise.resolve();

function withStoreLock(taskFn) {
  const next = writeQueue.then(taskFn, taskFn);
  writeQueue = next.catch(() => {});
  return next;
}

async function ensureDataFile(dataFile = DATA_FILE) {
  await fs.mkdir(path.dirname(dataFile), { recursive: true });
  try {
    await fs.access(dataFile);
  } catch {
    await fs.writeFile(dataFile, '[]\n', 'utf-8');
  }
}

async function readTasks(dataFile = DATA_FILE) {
  await ensureDataFile(dataFile);
  const raw = await fs.readFile(dataFile, 'utf-8');
  if (!raw.trim()) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

async function writeTasks(tasks, dataFile = DATA_FILE) {
  await ensureDataFile(dataFile);
  const tmpFile = `${dataFile}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(tasks, null, 2) + '\n', 'utf-8');
  await fs.rename(tmpFile, dataFile);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendNoContent(res) {
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const MAX_BYTES = 1024 * 1024;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });

    req.on('error', reject);
  });
}

async function handleApiRequest(req, res, pathname, dataFile) {
  const method = req.method || 'GET';

  // GET /api/tasks
  if (method === 'GET' && pathname === '/api/tasks') {
    const tasks = await withStoreLock(() => readTasks(dataFile));
    sendJson(res, 200, tasks);
    return true;
  }

  // POST /api/tasks (idempotent by client-generated UUID `id`)
  if (method === 'POST' && pathname === '/api/tasks') {
    const body = await readJsonBody(req);
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';

    if (!id || !title) {
      sendJson(res, 400, { error: 'Fields "id" and "title" are required.' });
      return true;
    }

    const result = await withStoreLock(async () => {
      const tasks = await readTasks(dataFile);
      const existing = tasks.find((task) => task.id === id);
      if (existing) {
        return { status: 200, task: existing };
      }

      const now = new Date().toISOString();
      const newTask = {
        id,
        title,
        completed: Boolean(body.completed),
        createdAt: typeof body.createdAt === 'string' ? body.createdAt : now,
        updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : now,
      };
      tasks.push(newTask);
      await writeTasks(tasks, dataFile);
      return { status: 201, task: newTask };
    });

    sendJson(res, result.status, result.task);
    return true;
  }

  // PATCH /api/tasks/:id and DELETE /api/tasks/:id
  const match = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (match) {
    const taskId = decodeURIComponent(match[1]);

    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      const result = await withStoreLock(async () => {
        const tasks = await readTasks(dataFile);
        const index = tasks.findIndex((task) => task.id === taskId);
        if (index === -1) {
          return null;
        }

        const current = tasks[index];
        const updated = {
          ...current,
          ...(typeof body.title === 'string' && body.title.trim()
            ? { title: body.title.trim() }
            : {}),
          ...(typeof body.completed === 'boolean'
            ? { completed: body.completed }
            : {}),
          updatedAt:
            typeof body.updatedAt === 'string'
              ? body.updatedAt
              : new Date().toISOString(),
        };
        tasks[index] = updated;
        await writeTasks(tasks, dataFile);
        return updated;
      });

      if (!result) {
        sendJson(res, 404, { error: 'Task not found.' });
        return true;
      }

      sendJson(res, 200, result);
      return true;
    }

    if (method === 'DELETE') {
      // Idempotent DELETE: returns 204 even if the task was already deleted.
      await withStoreLock(async () => {
        const tasks = await readTasks(dataFile);
        const filtered = tasks.filter((task) => task.id !== taskId);
        if (filtered.length !== tasks.length) {
          await writeTasks(filtered, dataFile);
        }
      });

      sendNoContent(res);
      return true;
    }
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'API endpoint not found.' });
    return true;
  }

  return false;
}

async function serveStaticFile(req, res, pathname, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolvedPath = path.resolve(publicDir, relativePath);

  // Prevent directory traversal outside publicDir
  if (
    resolvedPath !== publicDir &&
    !resolvedPath.startsWith(publicDir + path.sep)
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(resolvedPath);
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': contentType };

    if (path.basename(resolvedPath) === 'sw.js') {
      headers['Cache-Control'] = 'no-cache';
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const content = await fs.readFile(resolvedPath);
    res.end(content);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    throw err;
  }
}

function createServer({ dataFile = DATA_FILE, publicDir = PUBLIC_DIR } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const handled = await handleApiRequest(req, res, url.pathname, dataFile);
      if (!handled) {
        await serveStaticFile(req, res, url.pathname, publicDir);
      }
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  });
}

if (require.main === module) {
  ensureDataFile(DATA_FILE)
    .then(() => {
      const server = createServer();
      server.listen(PORT, () => {
        console.log(`Offline-first PWA server running at http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to initialize server:', err);
      process.exit(1);
    });
}

module.exports = {
  createServer,
  readTasks,
  writeTasks,
};
