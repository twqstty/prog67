import {
  getAllOutbox,
  completeOutboxItem,
  replaceTasksWithServer,
} from './db.js';

let isSyncing = false;
let listeners = {
  onStateChange: () => {},
  onLog: () => {},
};

export function getIsSyncing() {
  return isSyncing;
}

function emitLog(level, message) {
  listeners.onLog({
    timestamp: new Date().toLocaleTimeString('ru-RU', { hour12: false }),
    level,
    message,
  });
}

function buildRequest(item) {
  switch (item.type) {
    case 'CREATE':
      return {
        method: 'POST',
        url: '/api/tasks',
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item.payload),
        },
      };
    case 'UPDATE':
      return {
        method: 'PATCH',
        url: `/api/tasks/${encodeURIComponent(item.taskId)}`,
        options: {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item.payload),
        },
      };
    case 'DELETE':
      return {
        method: 'DELETE',
        url: `/api/tasks/${encodeURIComponent(item.taskId)}`,
        options: {
          method: 'DELETE',
        },
      };
    default:
      throw new Error(`Неизвестный тип операции outbox: ${item.type}`);
  }
}

export async function syncOutbox(trigger = 'manual') {
  if (isSyncing) {
    emitLog('info', 'Синхронизация уже выполняется (блокировка isSyncing)');
    return { status: 'busy' };
  }

  if (!navigator.onLine) {
    if (trigger === 'manual') {
      emitLog('warn', 'Нет подключения к сети (Офлайн) — отправка отложена');
    }
    listeners.onStateChange({ isSyncing: false });
    return { status: 'offline' };
  }

  isSyncing = true;
  listeners.onStateChange({ isSyncing: true });

  let processedCount = 0;

  try {
    const queue = await getAllOutbox();

    if (queue.length > 0) {
      const triggerLabel =
        trigger === 'online'
          ? 'восстановление сети (online)'
          : trigger === 'startup'
            ? 'запуск приложения'
            : trigger === 'mutation'
              ? 'изменение данных'
              : 'ручной запуск';

      emitLog(
        'info',
        `Старт синхронизации (${triggerLabel}): операций в очереди — ${queue.length}`
      );
    }

    for (const item of queue) {
      const req = buildRequest(item);
      let response;

      try {
        response = await fetch(req.url, req.options);
      } catch (networkErr) {
        emitLog(
          'error',
          `Сетевая ошибка на ${req.method} ${req.url}: ${networkErr.message}. Цикл остановлен для сохранения FIFO.`
        );
        return { status: 'network-error', processedCount };
      }

      if (!response.ok) {
        if (response.status === 404 && item.type === 'UPDATE') {
          emitLog(
            'warn',
            `${req.method} ${req.url} → 404 (задача удалена на сервере), запись убрана из outbox`
          );
          await completeOutboxItem(item.queueId, item.taskId);
          processedCount += 1;
          listeners.onStateChange({ isSyncing: true });
          continue;
        }

        emitLog(
          'error',
          `Ошибка сервера ${req.method} ${req.url} → ${response.status}. Цикл синхронизации остановлен.`
        );
        return { status: 'server-error', processedCount };
      }

      await completeOutboxItem(item.queueId, item.taskId);
      processedCount += 1;

      const label = item.payload?.title ? ` («${item.payload.title}»)` : '';
      emitLog('success', `${req.method} ${req.url} → ${response.status}${label}`);
      listeners.onStateChange({ isSyncing: true });
    }

    // Once outbox is drained, pull authoritative server state.
    try {
      const res = await fetch('/api/tasks', { cache: 'no-store' });
      if (res.ok) {
        const serverTasks = await res.json();
        await replaceTasksWithServer(serverTasks);
      }
    } catch (pullErr) {
      emitLog('warn', `Не удалось обновить список с сервера: ${pullErr.message}`);
    }

    if (processedCount > 0) {
      emitLog(
        'success',
        `Синхронизация завершена: отправлено ${processedCount}, очередь outbox пуста`
      );
    } else if (trigger === 'manual') {
      emitLog('info', 'Очередь outbox пуста, данные актуальны');
    }

    return { status: 'completed', processedCount };
  } finally {
    isSyncing = false;
    listeners.onStateChange({ isSyncing: false });
  }
}

export function initSyncEngine({ onStateChange, onLog, syncButtonEl } = {}) {
  if (typeof onStateChange === 'function') {
    listeners.onStateChange = onStateChange;
  }
  if (typeof onLog === 'function') {
    listeners.onLog = onLog;
  }

  window.addEventListener('online', () => {
    emitLog('info', 'Событие браузера online — запуск автосинхронизации');
    syncOutbox('online');
  });

  window.addEventListener('offline', () => {
    emitLog('warn', 'Событие браузера offline — переход в автономный режим');
    listeners.onStateChange({ isSyncing });
  });

  if (syncButtonEl) {
    syncButtonEl.addEventListener('click', () => {
      syncOutbox('manual');
    });
  }
}
