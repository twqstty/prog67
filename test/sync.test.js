'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer, readTasks } = require('../server');

function createMockIndexedDB() {
  const dbs = new Map();

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') req.onerror({ target: req });
      }
    });
    return req;
  }

  return {
    open(name, version) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      queueMicrotask(() => {
        let state = dbs.get(name);
        const needsUpgrade = !state || state.version < version;

        if (!state) {
          state = {
            version,
            stores: new Map(),
          };
          dbs.set(name, state);
        } else {
          state.version = version;
        }

        const dbApi = {
          objectStoreNames: {
            contains: (storeName) => state.stores.has(storeName),
          },
          createObjectStore(storeName, options = {}) {
            const store = {
              keyPath: options.keyPath || 'id',
              autoIncrement: Boolean(options.autoIncrement),
              seq: 0,
              records: new Map(),
              indexes: new Map(),
            };
            state.stores.set(storeName, store);
            return {
              createIndex(indexName, keyPath) {
                store.indexes.set(indexName, keyPath);
              },
            };
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() {
                if (typeof tx.onabort === 'function') tx.onabort();
              },
              objectStore(storeName) {
                if (!names.includes(storeName)) {
                  throw new Error(`Store ${storeName} not in transaction`);
                }
                const store = state.stores.get(storeName);

                function clone(val) {
                  return val === undefined ? undefined : structuredClone(val);
                }

                return {
                  put(value) {
                    return makeReq(() => {
                      const copy = clone(value);
                      const key = copy[store.keyPath];
                      store.records.set(key, copy);
                      return key;
                    });
                  },
                  add(value) {
                    return makeReq(() => {
                      const copy = clone(value);
                      let key = copy[store.keyPath];
                      if (store.autoIncrement && key === undefined) {
                        store.seq += 1;
                        key = store.seq;
                        copy[store.keyPath] = key;
                      }
                      store.records.set(key, copy);
                      return key;
                    });
                  },
                  get(key) {
                    return makeReq(() => clone(store.records.get(key)));
                  },
                  getAll() {
                    return makeReq(() =>
                      Array.from(store.records.values()).map((r) => clone(r))
                    );
                  },
                  delete(key) {
                    return makeReq(() => {
                      store.records.delete(key);
                    });
                  },
                  clear() {
                    return makeReq(() => {
                      store.records.clear();
                    });
                  },
                  count() {
                    return makeReq(() => store.records.size);
                  },
                  index(indexName) {
                    const keyPath = store.indexes.get(indexName);
                    return {
                      getAll(targetValue) {
                        return makeReq(() =>
                          Array.from(store.records.values())
                            .filter((rec) => rec[keyPath] === targetValue)
                            .map((r) => clone(r))
                        );
                      },
                    };
                  },
                };
              },
            };

            setTimeout(() => {
              if (typeof tx.oncomplete === 'function') tx.oncomplete();
            }, 5);

            return tx;
          },
          close() {},
        };

        req.result = dbApi;
        if (needsUpgrade && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === 'function') {
          req.onsuccess({ target: req });
        }
      });

      return req;
    },
  };
}

test('Client db.js + sync.js: offline FIFO (CREATE -> UPDATE -> DELETE), network stop, and isSyncing lock', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pwa-sync-test-'));
  const dataFile = path.join(tmpDir, 'tasks.json');
  const server = createServer({ dataFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const originalFetch = globalThis.fetch;
  const originalIndexedDB = globalThis.indexedDB;
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;

  let isOnline = false;
  let forceNetworkFailure = false;
  const eventListeners = new Map();
  const logs = [];

  globalThis.indexedDB = createMockIndexedDB();
  globalThis.window = {
    addEventListener(type, fn) {
      eventListeners.set(type, fn);
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return isOnline;
      },
    },
  });
  globalThis.fetch = (input, init) => {
    if (forceNetworkFailure) {
      return Promise.reject(new TypeError('Failed to fetch (simulated drop)'));
    }
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    return originalFetch(url, init);
  };

  try {
    const db = await import('../public/db.js');
    const sync = await import('../public/sync.js');

    sync.initSyncEngine({
      onLog: (entry) => logs.push(entry),
    });

    await db.openDB();

    // Create two tasks offline, toggle one, delete the other (CREATE -> DELETE FIFO)
    const { task: taskKeep } = await db.createTaskLocal('Офлайн задача');
    const { task: taskDelete } = await db.createTaskLocal('Создать и удалить в офлайне');
    await db.toggleTaskLocal(taskKeep.id);
    await db.deleteTaskLocal(taskDelete.id);

    assert.equal(await db.getOutboxCount(), 4);
    const localTasksOffline = await db.getAllTasks();
    assert.equal(localTasksOffline.length, 1);
    assert.equal(localTasksOffline[0].syncStatus, 'pending');
    assert.equal(localTasksOffline[0].completed, true);

    // Try syncing while offline -> skipped without touching outbox
    const offlineAttempt = await sync.syncOutbox('manual');
    assert.equal(offlineAttempt.status, 'offline');
    assert.equal(await db.getOutboxCount(), 4);

    // Come back online, but simulate mid-sync network failure on first request
    isOnline = true;
    forceNetworkFailure = true;
    const failedSync = await sync.syncOutbox('online');
    assert.equal(failedSync.status, 'network-error');
    assert.equal(await db.getOutboxCount(), 4); // FIFO preserved

    // Restore network and trigger online event
    forceNetworkFailure = false;
    const [syncResult, parallelAttempt] = await Promise.all([
      sync.syncOutbox('online'),
      sync.syncOutbox('manual'), // Must be blocked by isSyncing lock
    ]);

    assert.equal(syncResult.status, 'completed');
    assert.equal(syncResult.processedCount, 4);
    assert.equal(parallelAttempt.status, 'busy');
    assert.equal(await db.getOutboxCount(), 0);

    const finalLocalTasks = await db.getAllTasks();
    assert.equal(finalLocalTasks.length, 1);
    assert.equal(finalLocalTasks[0].id, taskKeep.id);
    assert.equal(finalLocalTasks[0].completed, true);
    assert.equal(finalLocalTasks[0].syncStatus, 'synced');

    const serverTasks = await readTasks(dataFile);
    assert.equal(serverTasks.length, 1);
    assert.equal(serverTasks[0].id, taskKeep.id);
    assert.equal(serverTasks[0].completed, true);
    assert.ok(logs.some((l) => l.message.includes('POST /api/tasks → 201')));
    assert.ok(logs.some((l) => l.message.includes('PATCH /api/tasks/')));
    assert.ok(logs.some((l) => l.message.includes('DELETE /api/tasks/')));
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.indexedDB = originalIndexedDB;
    globalThis.window = originalWindow;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: originalNavigator,
      });
    }
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
