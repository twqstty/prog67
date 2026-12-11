import {
  openDB,
  getAllTasks,
  createTaskLocal,
  toggleTaskLocal,
  deleteTaskLocal,
  getOutboxCount,
} from './db.js';
import { initSyncEngine, syncOutbox, getIsSyncing } from './sync.js';

const networkBadgeEl = document.getElementById('network-badge');
const networkLabelEl = document.getElementById('network-label');
const outboxBadgeEl = document.getElementById('outbox-badge');
const outboxCountEl = document.getElementById('outbox-count');
const swBadgeEl = document.getElementById('sw-badge');
const syncBtnEl = document.getElementById('sync-btn');
const taskFormEl = document.getElementById('task-form');
const taskInputEl = document.getElementById('task-input');
const taskListEl = document.getElementById('task-list');
const emptyStateEl = document.getElementById('empty-state');
const tasksSummaryEl = document.getElementById('tasks-summary');
const syncLogEl = document.getElementById('sync-log');
const clearLogBtnEl = document.getElementById('clear-log-btn');
const filterBtns = document.querySelectorAll('.filter-btn');

let currentFilter = 'all';

function appendLog({ timestamp, level = 'info', message }) {
  const item = document.createElement('li');
  item.className = `log-entry log-${level}`;

  const timeSpan = document.createElement('span');
  timeSpan.className = 'log-time';
  timeSpan.textContent = `[${timestamp}]`;

  const msgSpan = document.createElement('span');
  msgSpan.textContent = message;

  item.append(timeSpan, msgSpan);
  syncLogEl.prepend(item);
}

function logLocal(level, message) {
  appendLog({
    timestamp: new Date().toLocaleTimeString('ru-RU', { hour12: false }),
    level,
    message,
  });
}

function updateNetworkStatus() {
  const online = navigator.onLine;
  networkBadgeEl.classList.toggle('status-online', online);
  networkBadgeEl.classList.toggle('status-offline', !online);
  networkLabelEl.textContent = online ? 'Онлайн' : 'Офлайн';
}

function updateSyncButton(syncing) {
  syncBtnEl.disabled = syncing;
  syncBtnEl.textContent = syncing ? 'Синхронизация...' : 'Синхронизировать';
}

async function renderState() {
  const [tasks, outboxCount] = await Promise.all([getAllTasks(), getOutboxCount()]);

  outboxCountEl.textContent = String(outboxCount);
  outboxBadgeEl.classList.toggle('status-queue-pending', outboxCount > 0);

  const visibleTasks = tasks.filter((task) => {
    if (currentFilter === 'active') return !task.completed;
    if (currentFilter === 'completed') return task.completed;
    return true;
  });

  const completedCount = tasks.filter((task) => task.completed).length;
  tasksSummaryEl.textContent = `Всего: ${tasks.length} • Выполнено: ${completedCount}`;

  taskListEl.innerHTML = '';
  emptyStateEl.classList.toggle('hidden', visibleTasks.length > 0);

  for (const task of visibleTasks) {
    const li = document.createElement('li');
    li.className = `task-item${task.completed ? ' completed' : ''}`;
    li.dataset.id = task.id;

    const left = document.createElement('div');
    left.className = 'task-left';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'task-checkbox';
    checkbox.checked = Boolean(task.completed);
    checkbox.setAttribute('aria-label', `Отметить задачу «${task.title}»`);
    checkbox.addEventListener('change', () => handleToggleTask(task.id));

    const titleSpan = document.createElement('span');
    titleSpan.className = 'task-title';
    titleSpan.textContent = task.title;

    left.append(checkbox, titleSpan);

    const actions = document.createElement('div');
    actions.className = 'task-actions';

    const badge = document.createElement('span');
    const isPending = task.syncStatus !== 'synced';
    badge.className = `sync-badge ${
      isPending ? 'sync-badge-pending' : 'sync-badge-synced'
    }`;
    badge.textContent = isPending ? 'Ожидает отправки' : 'Синхронизировано';

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'delete-btn';
    deleteBtn.title = 'Удалить задачу';
    deleteBtn.setAttribute('aria-label', `Удалить «${task.title}»`);
    deleteBtn.textContent = '✕';
    deleteBtn.addEventListener('click', () => handleDeleteTask(task.id));

    actions.append(badge, deleteBtn);
    li.append(left, actions);
    taskListEl.append(li);
  }
}

async function handleCreateTask(event) {
  event.preventDefault();
  const title = taskInputEl.value.trim();
  if (!title) return;

  taskInputEl.value = '';
  const { task } = await createTaskLocal(title);
  await renderState();

  if (!navigator.onLine) {
    logLocal('warn', `CREATE в офлайне: «${task.title}» → IndexedDB (outbox)`);
  } else {
    await syncOutbox('mutation');
  }
}

async function handleToggleTask(id) {
  const updated = await toggleTaskLocal(id);
  if (!updated) return;

  await renderState();

  if (!navigator.onLine) {
    logLocal(
      'warn',
      `UPDATE в офлайне: «${updated.title}» (${
        updated.completed ? 'выполнена' : 'активна'
      }) → outbox`
    );
  } else {
    await syncOutbox('mutation');
  }
}

async function handleDeleteTask(id) {
  const deleted = await deleteTaskLocal(id);
  if (!deleted) return;

  await renderState();

  if (!navigator.onLine) {
    logLocal('warn', `DELETE в офлайне: «${deleted.title}» → outbox`);
  } else {
    await syncOutbox('mutation');
  }
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    swBadgeEl.textContent = 'SW: не поддерживается';
    return;
  }

  try {
    const registration = await navigator.serviceWorker.register('/sw.js');
    swBadgeEl.textContent = registration.active
      ? 'SW: активен'
      : 'SW: установлен';
    navigator.serviceWorker.ready.then(() => {
      swBadgeEl.textContent = 'SW: активен';
    });
  } catch (err) {
    swBadgeEl.textContent = 'SW: ошибка';
    logLocal('error', `Ошибка регистрации Service Worker: ${err.message}`);
  }
}

async function bootstrap() {
  updateNetworkStatus();
  await openDB();
  await renderState();

  initSyncEngine({
    syncButtonEl: syncBtnEl,
    onStateChange: async ({ isSyncing }) => {
      updateNetworkStatus();
      updateSyncButton(Boolean(isSyncing));
      await renderState();
    },
    onLog: appendLog,
  });

  taskFormEl.addEventListener('submit', handleCreateTask);
  clearLogBtnEl.addEventListener('click', () => {
    syncLogEl.innerHTML = '';
  });

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentFilter = btn.dataset.filter || 'all';
      filterBtns.forEach((b) => b.classList.toggle('active', b === btn));
      await renderState();
    });
  });

  await registerServiceWorker();

  updateSyncButton(getIsSyncing());
  if (navigator.onLine) {
    await syncOutbox('startup');
  } else {
    logLocal('warn', 'Запуск в автономном режиме — загружено из IndexedDB и Cache Storage');
  }
}

bootstrap().catch((err) => {
  console.error('Initialization failed:', err);
  logLocal('error', `Ошибка инициализации: ${err.message}`);
});
