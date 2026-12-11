export const DB_NAME = 'offline-tasks-db';
export const DB_VERSION = 1;
export const TASKS_STORE = 'tasks';
export const OUTBOX_STORE = 'outbox';

let dbPromise = null;

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(TASKS_STORE)) {
        const tasksStore = db.createObjectStore(TASKS_STORE, { keyPath: 'id' });
        tasksStore.createIndex('createdAt', 'createdAt', { unique: false });
      }

      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        const outboxStore = db.createObjectStore(OUTBOX_STORE, {
          keyPath: 'queueId',
          autoIncrement: true,
        });
        outboxStore.createIndex('taskId', 'taskId', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error);
    };
  });

  return dbPromise;
}

export async function getAllTasks() {
  const db = await openDB();
  const tx = db.transaction(TASKS_STORE, 'readonly');
  const store = tx.objectStore(TASKS_STORE);
  const tasks = await requestToPromise(store.getAll());
  await transactionDone(tx);
  return tasks.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export async function createTaskLocal(title) {
  const cleanTitle = title.trim();
  if (!cleanTitle) {
    throw new Error('Название задачи не может быть пустым');
  }

  const db = await openDB();
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  const task = {
    id,
    title: cleanTitle,
    completed: false,
    syncStatus: 'pending',
    createdAt: now,
    updatedAt: now,
  };

  const outboxEntry = {
    opId: crypto.randomUUID(),
    type: 'CREATE',
    taskId: id,
    payload: {
      id: task.id,
      title: task.title,
      completed: task.completed,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    },
    createdAt: now,
  };

  const tx = db.transaction([TASKS_STORE, OUTBOX_STORE], 'readwrite');
  tx.objectStore(TASKS_STORE).put(task);
  const queueId = await requestToPromise(tx.objectStore(OUTBOX_STORE).add(outboxEntry));
  await transactionDone(tx);

  return { task, outboxEntry: { ...outboxEntry, queueId } };
}

export async function toggleTaskLocal(id) {
  const db = await openDB();
  const tx = db.transaction([TASKS_STORE, OUTBOX_STORE], 'readwrite');
  const tasksStore = tx.objectStore(TASKS_STORE);
  const outboxStore = tx.objectStore(OUTBOX_STORE);

  const existing = await requestToPromise(tasksStore.get(id));
  if (!existing) {
    tx.abort();
    return null;
  }

  const now = new Date().toISOString();
  const updated = {
    ...existing,
    completed: !existing.completed,
    syncStatus: 'pending',
    updatedAt: now,
  };

  const outboxEntry = {
    opId: crypto.randomUUID(),
    type: 'UPDATE',
    taskId: id,
    payload: {
      title: updated.title,
      completed: updated.completed,
      updatedAt: now,
    },
    createdAt: now,
  };

  tasksStore.put(updated);
  outboxStore.add(outboxEntry);
  await transactionDone(tx);

  return updated;
}

export async function deleteTaskLocal(id) {
  const db = await openDB();
  const tx = db.transaction([TASKS_STORE, OUTBOX_STORE], 'readwrite');
  const tasksStore = tx.objectStore(TASKS_STORE);
  const outboxStore = tx.objectStore(OUTBOX_STORE);

  const existing = await requestToPromise(tasksStore.get(id));
  if (!existing) {
    tx.abort();
    return null;
  }

  const now = new Date().toISOString();
  const outboxEntry = {
    opId: crypto.randomUUID(),
    type: 'DELETE',
    taskId: id,
    payload: {
      title: existing.title,
    },
    createdAt: now,
  };

  tasksStore.delete(id);
  outboxStore.add(outboxEntry);
  await transactionDone(tx);

  return existing;
}

export async function getAllOutbox() {
  const db = await openDB();
  const tx = db.transaction(OUTBOX_STORE, 'readonly');
  const items = await requestToPromise(tx.objectStore(OUTBOX_STORE).getAll());
  await transactionDone(tx);
  return items.sort((a, b) => a.queueId - b.queueId);
}

export async function getOutboxCount() {
  const db = await openDB();
  const tx = db.transaction(OUTBOX_STORE, 'readonly');
  const count = await requestToPromise(tx.objectStore(OUTBOX_STORE).count());
  await transactionDone(tx);
  return count;
}

export async function completeOutboxItem(queueId, taskId) {
  const db = await openDB();
  const tx = db.transaction([OUTBOX_STORE, TASKS_STORE], 'readwrite');
  const outboxStore = tx.objectStore(OUTBOX_STORE);
  const tasksStore = tx.objectStore(TASKS_STORE);

  await requestToPromise(outboxStore.delete(queueId));

  const remainingForTask = await requestToPromise(
    outboxStore.index('taskId').getAll(taskId)
  );

  if (remainingForTask.length === 0) {
    const task = await requestToPromise(tasksStore.get(taskId));
    if (task) {
      tasksStore.put({ ...task, syncStatus: 'synced' });
    }
  }

  await transactionDone(tx);
}

export async function replaceTasksWithServer(serverTasks) {
  const db = await openDB();
  const tx = db.transaction([TASKS_STORE, OUTBOX_STORE], 'readwrite');
  const outboxStore = tx.objectStore(OUTBOX_STORE);
  const tasksStore = tx.objectStore(TASKS_STORE);

  const pendingCount = await requestToPromise(outboxStore.count());
  if (pendingCount > 0) {
    await transactionDone(tx);
    return false;
  }

  await requestToPromise(tasksStore.clear());
  for (const serverTask of serverTasks) {
    tasksStore.put({
      ...serverTask,
      syncStatus: 'synced',
    });
  }

  await transactionDone(tx);
  return true;
}
