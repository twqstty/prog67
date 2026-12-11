'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer, readTasks } = require('../server');

async function startTestServer() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pwa-tasks-test-'));
  const dataFile = path.join(tmpDir, 'tasks.json');
  const server = createServer({ dataFile });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    dataFile,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('REST API CRUD and idempotency for POST / DELETE', async () => {
  const ctx = await startTestServer();
  try {
    // 1. Initial GET returns empty list
    let res = await fetch(`${ctx.baseUrl}/api/tasks`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);

    // 2. POST creates a task (201)
    const id = '11111111-1111-4111-8111-111111111111';
    const payload = { id, title: 'Проверить IndexedDB', completed: false };
    res = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(created.id, id);
    assert.equal(created.title, payload.title);

    // 3. Repeated POST with same id is idempotent (200, no duplicate)
    res = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    const tasksAfterDuplicatePost = await readTasks(ctx.dataFile);
    assert.equal(tasksAfterDuplicatePost.length, 1);

    // 4. PATCH updates completed state (200)
    res = await fetch(`${ctx.baseUrl}/api/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ completed: true }),
    });
    assert.equal(res.status, 200);
    const patched = await res.json();
    assert.equal(patched.completed, true);

    // 5. DELETE removes task (204)
    res = await fetch(`${ctx.baseUrl}/api/tasks/${id}`, { method: 'DELETE' });
    assert.equal(res.status, 204);
    assert.equal((await readTasks(ctx.dataFile)).length, 0);

    // 6. Repeated DELETE is idempotent (204)
    res = await fetch(`${ctx.baseUrl}/api/tasks/${id}`, { method: 'DELETE' });
    assert.equal(res.status, 204);
  } finally {
    await ctx.close();
  }
});

test('Static App Shell assets are served with correct MIME types', async () => {
  const ctx = await startTestServer();
  try {
    const routes = [
      ['/', 'text/html'],
      ['/db.js', 'application/javascript'],
      ['/sync.js', 'application/javascript'],
      ['/sw.js', 'application/javascript'],
      ['/app.js', 'application/javascript'],
      ['/styles.css', 'text/css'],
      ['/manifest.webmanifest', 'application/manifest+json'],
    ];

    for (const [route, expectedType] of routes) {
      const res = await fetch(`${ctx.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      assert.ok(
        res.headers.get('content-type').includes(expectedType),
        `Expected ${expectedType} for ${route}`
      );
    }
  } finally {
    await ctx.close();
  }
});
