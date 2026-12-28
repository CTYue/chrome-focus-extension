'use strict';

jest.useFakeTimers();

// ── Chrome API mock factory ──────────────────────────────────────────────────

// Minimal in-memory chrome.storage area.
function makeStorageArea() {
  const data = {};
  return {
    data,
    get: jest.fn(async (keys) => {
      const list = keys == null ? Object.keys(data) : [].concat(keys);
      const out = {};
      for (const k of list) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    }),
    set: jest.fn(async (items) => {
      Object.assign(data, structuredClone(items));
    }),
  };
}

function makeChrome() {
  const alarms = new Map();
  return {
    windows: {
      onCreated: { addListener: jest.fn() },
      getAll:    jest.fn().mockResolvedValue([]),
      remove:    jest.fn().mockResolvedValue(undefined),
      update:    jest.fn().mockResolvedValue(undefined),
    },
    tabs: {
      onCreated: { addListener: jest.fn() },
      onRemoved: { addListener: jest.fn() },
      onUpdated: { addListener: jest.fn() },
      onReplaced: { addListener: jest.fn() },
      query:     jest.fn().mockResolvedValue([]),
      move:      jest.fn().mockResolvedValue(undefined),
      remove:    jest.fn().mockResolvedValue(undefined),
      update:    jest.fn().mockResolvedValue(undefined),
    },
    storage: {
      sync:      { get: jest.fn() },
      local:     makeStorageArea(),
      onChanged: { addListener: jest.fn() },
    },
    alarms: {
      _alarms: alarms,
      onAlarm: { addListener: jest.fn() },
      get:    jest.fn(async (name) => alarms.get(name)),
      create: jest.fn(async (name, info) => { alarms.set(name, { name, ...info }); }),
      clear:  jest.fn(async (name) => alarms.delete(name)),
    },
    bookmarks: {
      search: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (b) => ({ id: b.url ? 'bm' : 'folder1', ...b })),
    },
    notifications: { create: jest.fn() },
    action: {
      setBadgeText:            jest.fn().mockResolvedValue(undefined),
      setBadgeBackgroundColor: jest.fn().mockResolvedValue(undefined),
    },
    runtime: {
      onMessage:   { addListener: jest.fn() },
      onInstalled: { addListener: jest.fn() },
      onStartup:   { addListener: jest.fn() },
    },
  };
}

const DEFAULTS = { maxWindows: 1, maxTabs: 20, enabled: true, notifyBlocked: true };

// Shorthand builders
const mkWin = (id, extra = {}) => ({ id, type: 'normal', incognito: false, ...extra });
const mkTab = (id, windowId, extra = {}) => ({ id, windowId, active: false, ...extra });

// ── Test suite ───────────────────────────────────────────────────────────────

describe('background', () => {
  let onWindowCreated, onTabCreated, onTabRemoved, onMessage;

  beforeEach(async () => {
    jest.resetModules();

    global.chrome = makeChrome();
    chrome.storage.sync.get.mockResolvedValue({ ...DEFAULTS });
    chrome.tabs.query.mockResolvedValue([mkTab(1, 1)]); // Chrome has a tab open at startup

    require('../background.js');


    // Capture registered listeners
    onWindowCreated = chrome.windows.onCreated.addListener.mock.calls[0][0];
    onTabCreated    = chrome.tabs.onCreated.addListener.mock.calls[0][0];
    onTabRemoved    = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
    onMessage       = chrome.runtime.onMessage.addListener.mock.calls[0][0];

    // Let the service-worker startup work (alarm scheduling, tab reconciliation)
    // finish, then forget those calls so tests only see their own.
    await jest.runAllTimersAsync();
    jest.clearAllMocks();
    chrome.tabs.query.mockResolvedValue([]);
  });

  // Trigger mergeAllWindows through the message channel and await the result.
  function callMerge() {
    return new Promise((resolve) => {
      onMessage({ action: 'mergeAllWindows' }, {}, resolve);
    });
  }

  // ── Window limit ───────────────────────────────────────────────────────────

  describe('window limit enforcement', () => {
    // Helper: run the window-created handler to completion, flushing all
    // async steps and the internal 150 ms setTimeout in the right order.
    async function fireWindowCreated(newWindow) {
      const p = onWindowCreated(newWindow);
      await jest.runAllTimersAsync(); // drains microtasks, then fires the 150 ms timer
      await p;
    }

    test('skips popup-type windows', async () => {
      await onWindowCreated(mkWin(2, { type: 'popup' }));
      expect(chrome.windows.getAll).not.toHaveBeenCalled();
    });

    test('skips incognito windows', async () => {
      await onWindowCreated(mkWin(2, { incognito: true }));
      expect(chrome.windows.getAll).not.toHaveBeenCalled();
    });

    test('does nothing when Focus Mode is disabled', async () => {
      chrome.storage.sync.get.mockResolvedValue({ ...DEFAULTS, enabled: false });
      await onWindowCreated(mkWin(2));
      expect(chrome.windows.getAll).not.toHaveBeenCalled();
    });

    test('allows a window when within the configured limit', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1)]);

      await fireWindowCreated(mkWin(1));

      expect(chrome.tabs.move).not.toHaveBeenCalled();
      expect(chrome.windows.remove).not.toHaveBeenCalled();
    });

    test('moves tabs to the oldest window when limit is exceeded', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query.mockResolvedValue([mkTab(10, 2, { active: true }), mkTab(11, 2)]);

      await fireWindowCreated(mkWin(2));

      expect(chrome.tabs.move).toHaveBeenCalledWith(10, { windowId: 1, index: -1 });
      expect(chrome.tabs.move).toHaveBeenCalledWith(11, { windowId: 1, index: -1 });
    });

    test('re-pins pinned tabs after moving them', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query.mockResolvedValue([mkTab(10, 2, { pinned: true }), mkTab(11, 2)]);

      await fireWindowCreated(mkWin(2));

      expect(chrome.tabs.update).toHaveBeenCalledWith(10, { pinned: true });
      expect(chrome.tabs.update).not.toHaveBeenCalledWith(11, { pinned: true });
    });

    test('closes the extra window after moving its tabs', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query.mockResolvedValue([mkTab(10, 2)]);

      await fireWindowCreated(mkWin(2));

      expect(chrome.windows.remove).toHaveBeenCalledWith(2);
    });

    test('focuses the target window and activates the originally-active tab', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query.mockResolvedValue([mkTab(10, 2, { active: true }), mkTab(11, 2)]);

      await fireWindowCreated(mkWin(2));

      expect(chrome.windows.update).toHaveBeenCalledWith(1, { focused: true });
      expect(chrome.tabs.update).toHaveBeenCalledWith(10, { active: true });
    });

    test('sends a notification when notifyBlocked is enabled', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query.mockResolvedValue([mkTab(10, 2)]);

      await fireWindowCreated(mkWin(2));

      expect(chrome.notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Window blocked' }),
      );
    });

    test('omits notification when notifyBlocked is disabled', async () => {
      chrome.storage.sync.get.mockResolvedValue({ ...DEFAULTS, notifyBlocked: false });
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query.mockResolvedValue([mkTab(10, 2)]);

      await fireWindowCreated(mkWin(2));

      expect(chrome.notifications.create).not.toHaveBeenCalled();
    });
  });

  // ── Tab limit ──────────────────────────────────────────────────────────────

  describe('tab limit enforcement', () => {
    test('never blocks extension own pages (options, popup)', async () => {
      // Even with 21 tabs already open, opening the options page must be allowed.
      const tabs = Array.from({ length: 21 }, (_, i) => mkTab(i + 1, 1));
      chrome.tabs.query.mockResolvedValue(tabs);

      await onTabCreated(mkTab(22, 1, { pendingUrl: 'chrome-extension://abcdef/options.html' }));

      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('does nothing when Focus Mode is disabled', async () => {
      chrome.storage.sync.get.mockResolvedValue({ ...DEFAULTS, enabled: false });
      await onTabCreated(mkTab(1, 1));
      expect(chrome.tabs.query).not.toHaveBeenCalled();
    });

    test('does nothing when maxTabs is 0 (unlimited)', async () => {
      chrome.storage.sync.get.mockResolvedValue({ ...DEFAULTS, maxTabs: 0 });
      await onTabCreated(mkTab(1, 1));
      expect(chrome.tabs.query).not.toHaveBeenCalled();
    });

    test('allows tabs within the limit', async () => {
      const tabs = Array.from({ length: 10 }, (_, i) => mkTab(i + 1, 1));
      chrome.tabs.query.mockResolvedValue(tabs);

      await onTabCreated(mkTab(10, 1));

      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('blocks a new tab when the limit is exceeded', async () => {
      const tabs = Array.from({ length: 21 }, (_, i) => mkTab(i + 1, 1));
      chrome.tabs.query.mockResolvedValue(tabs);

      await onTabCreated(mkTab(21, 1));

      expect(chrome.tabs.remove).toHaveBeenCalledWith(21);
    });

    test('never closes a pinned tab, even over the limit', async () => {
      const tabs = Array.from({ length: 21 }, (_, i) => mkTab(i + 1, 1));
      chrome.tabs.query.mockResolvedValue(tabs);

      await onTabCreated(mkTab(21, 1, { pinned: true }));

      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('sends a notification when a tab is blocked', async () => {
      const tabs = Array.from({ length: 21 }, (_, i) => mkTab(i + 1, 1));
      chrome.tabs.query.mockResolvedValue(tabs);

      await onTabCreated(mkTab(21, 1));

      expect(chrome.notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Tab blocked' }),
      );
    });
  });

  // ── Merge baseline ─────────────────────────────────────────────────────────

  describe('merge baseline', () => {
    test('onTabRemoved does nothing when no baseline exists for that window', async () => {
      await onTabRemoved(99, { windowId: 1 });
      expect(chrome.tabs.query).not.toHaveBeenCalled();
    });

    test('baseline allows tab creation up to the post-merge count', async () => {
      // Set up a merge that produces 25 tabs (above maxTabs=20) → baseline=25
      const w1 = Array.from({ length: 15 }, (_, i) => mkTab(i + 1, 1));
      const w2 = Array.from({ length: 10 }, (_, i) => mkTab(i + 16, 2));
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce(w1)
        .mockResolvedValueOnce(w2)
        .mockResolvedValueOnce([...w1, ...w2]); // final count = 25

      await callMerge();

      // 23 tabs (within baseline of 25) — should NOT be blocked
      chrome.tabs.query.mockResolvedValueOnce(
        Array.from({ length: 23 }, (_, i) => mkTab(i + 1, 1)),
      );
      await onTabCreated(mkTab(23, 1));

      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('baseline blocks tabs that exceed the post-merge count', async () => {
      const w1 = Array.from({ length: 15 }, (_, i) => mkTab(i + 1, 1));
      const w2 = Array.from({ length: 10 }, (_, i) => mkTab(i + 16, 2));
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce(w1)
        .mockResolvedValueOnce(w2)
        .mockResolvedValueOnce([...w1, ...w2]); // 25 tabs → baseline = 25

      await callMerge();

      // 26 tabs → exceeds baseline of 25 → must be blocked
      chrome.tabs.query.mockResolvedValueOnce(
        Array.from({ length: 26 }, (_, i) => mkTab(i + 1, 1)),
      );
      await onTabCreated(mkTab(26, 1));

      expect(chrome.tabs.remove).toHaveBeenCalledWith(26);
    });
  });

  // ── mergeAllWindows ────────────────────────────────────────────────────────

  describe('mergeAllWindows', () => {
    test('returns zero counts when only one window is open', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1)]);

      const result = await callMerge();

      expect(result).toEqual({ windowsMerged: 0, tabsMoved: 0 });
      expect(chrome.tabs.move).not.toHaveBeenCalled();
    });

    test('picks the window with the lowest ID as the merge target', async () => {
      // Windows arrive unsorted; window 1 should still be chosen.
      chrome.windows.getAll.mockResolvedValue([mkWin(3), mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce([mkTab(10, 1)]) // win 1
        .mockResolvedValueOnce([mkTab(20, 2)]) // win 2
        .mockResolvedValueOnce([mkTab(30, 3)]) // win 3
        .mockResolvedValueOnce([mkTab(10, 1), mkTab(20, 1), mkTab(30, 1)]); // final count

      await callMerge();

      const targetWindowIds = chrome.tabs.move.mock.calls.map(([, dest]) => dest.windowId);
      expect(targetWindowIds.every((id) => id === 1)).toBe(true);
    });

    test('sorts all tabs by ID (creation order) across windows', async () => {
      // Tab IDs interleaved: 10 & 30 in win1, 20 in win2.
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce([mkTab(10, 1), mkTab(30, 1)])
        .mockResolvedValueOnce([mkTab(20, 2)])
        .mockResolvedValueOnce([mkTab(10, 1), mkTab(20, 1), mkTab(30, 1)]);

      await callMerge();

      expect(chrome.tabs.move).toHaveBeenNthCalledWith(1, 10, { windowId: 1, index: 0 });
      expect(chrome.tabs.move).toHaveBeenNthCalledWith(2, 20, { windowId: 1, index: 1 });
      expect(chrome.tabs.move).toHaveBeenNthCalledWith(3, 30, { windowId: 1, index: 2 });
    });

    test('closes every extra window after merging', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2), mkWin(3)]);
      chrome.tabs.query
        .mockResolvedValueOnce([mkTab(1, 1)])
        .mockResolvedValueOnce([mkTab(2, 2)])
        .mockResolvedValueOnce([mkTab(3, 3)])
        .mockResolvedValueOnce([mkTab(1, 1), mkTab(2, 1), mkTab(3, 1)]);

      const result = await callMerge();

      expect(chrome.windows.remove).toHaveBeenCalledWith(2);
      expect(chrome.windows.remove).toHaveBeenCalledWith(3);
      expect(result.windowsMerged).toBe(2);
    });

    test('focuses the target window after the merge', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce([mkTab(1, 1)])
        .mockResolvedValueOnce([mkTab(2, 2)])
        .mockResolvedValueOnce([mkTab(1, 1), mkTab(2, 1)]);

      await callMerge();

      expect(chrome.windows.update).toHaveBeenCalledWith(1, { focused: true });
    });

    test('re-pins pinned tabs after merging', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce([mkTab(1, 1)])
        .mockResolvedValueOnce([mkTab(2, 2, { pinned: true })])
        .mockResolvedValueOnce([mkTab(1, 1), mkTab(2, 1)]);

      await callMerge();

      expect(chrome.tabs.update.mock.calls).toEqual([[2, { pinned: true }]]);
    });

    test('reports the correct tabsMoved count', async () => {
      chrome.windows.getAll.mockResolvedValue([mkWin(1), mkWin(2)]);
      chrome.tabs.query
        .mockResolvedValueOnce([mkTab(1, 1), mkTab(3, 1)])
        .mockResolvedValueOnce([mkTab(2, 2)])
        .mockResolvedValueOnce([mkTab(1, 1), mkTab(2, 1), mkTab(3, 1)]);

      const result = await callMerge();

      expect(result.tabsMoved).toBe(3);
    });
  });

  // ── Tab age cleanup ────────────────────────────────────────────────────────

  describe('auto-close old tabs', () => {
    const HOUR = 60 * 60 * 1000;
    const AUTO = { ...DEFAULTS, autoCloseTabs: true, maxTabAgeHours: 48 };
    const OLD = 'https://old.com';
    const page = (id, url, extra = {}) => mkTab(id, 1, { url, title: url, ...extra });
    const ago = (hours) => Date.now() - hours * HOUR;
    const records = () => chrome.storage.local.data.tabOpenTimes;
    const listener = (event) => event.addListener.mock.calls[0][0];
    const runCleanup = () => listener(chrome.alarms.onAlarm)({ name: 'checkOldTabs' });

    // Start a fresh service worker with the given open tabs and saved state.
    async function startWorker({ tabs = [], times = {}, settings = AUTO, alarm } = {}) {
      jest.resetModules();
      global.chrome = makeChrome();
      chrome.storage.sync.get.mockResolvedValue({ ...settings });
      chrome.storage.local.data.tabOpenTimes = times;
      chrome.tabs.query.mockResolvedValue(tabs);
      if (alarm) chrome.alarms._alarms.set('checkOldTabs', alarm);
      require('../background.js');
      await jest.runAllTimersAsync();
    }

    test('bookmarks and closes only tabs past the threshold', async () => {
      await startWorker({
        tabs: [page(1, OLD), page(2, 'https://new.com')],
        times: { 1: { openedAt: ago(49), url: OLD }, 2: { openedAt: ago(1), url: 'https://new.com' } },
      });
      await runCleanup();
      expect(chrome.bookmarks.create).toHaveBeenCalledWith({ parentId: 'folder1', title: OLD, url: OLD });
      expect(chrome.tabs.remove.mock.calls).toEqual([[1]]);
    });

    test('keeps the tab open when its bookmark cannot be saved', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await startWorker({ tabs: [page(1, OLD)], times: { 1: { openedAt: ago(49), url: OLD } } });
      chrome.bookmarks.search.mockResolvedValue([{ id: 'f', title: 'Closed Tabs' }]);
      chrome.bookmarks.create.mockRejectedValue(new Error('nope'));
      await runCleanup();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
      expect(chrome.notifications.create).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    test('only considers unpinned tabs', async () => {
      const pinned = page(1, OLD, { pinned: true });
      await startWorker({ tabs: [pinned], times: { 1: { openedAt: ago(100), url: OLD } } });
      chrome.tabs.query.mockImplementation(async (q) => (q.pinned === false ? [] : [pinned]));
      await runCleanup();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('never closes the active tab', async () => {
      await startWorker({
        tabs: [page(1, OLD, { active: true })],
        times: { 1: { openedAt: ago(100), url: OLD } },
      });
      await runCleanup();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('does nothing when auto-close is off', async () => {
      await startWorker({
        tabs: [page(1, OLD)],
        times: { 1: { openedAt: ago(100), url: OLD } },
        settings: { ...AUTO, autoCloseTabs: false },
      });
      await runCleanup();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    test('tracks tabs that were already open, but not incognito ones', async () => {
      await startWorker({ tabs: [page(1, 'https://a.com'), page(2, 'https://b.com', { incognito: true })] });
      expect(records()).toEqual({ 1: { openedAt: Date.now(), url: 'https://a.com' } });
    });

    test('keeps ages saved by version 1.0.0', async () => {
      const openedAt = ago(49);
      await startWorker({ tabs: [page(1, OLD)], times: { 1: openedAt } });
      expect(records()).toEqual({ 1: { openedAt, url: OLD } });
    });

    test('restored tabs keep their age despite new IDs', async () => {
      const [a, b] = [ago(49), ago(10)];
      await startWorker({
        tabs: [page(101, OLD), page(102, OLD), page(103, OLD)],
        times: { 5: { openedAt: b, url: OLD }, 6: { openedAt: a, url: OLD } },
      });
      expect([101, 102, 103].map((id) => records()[id].openedAt)).toEqual([a, b, Date.now()]);
    });

    test('tabs restored after the worker starts keep their age', async () => {
      const openedAt = ago(49);
      await startWorker({ tabs: [page(100, 'https://x.com')], times: { 5: { openedAt, url: OLD } } });
      await listener(chrome.tabs.onCreated)(page(101, '', { pendingUrl: OLD }));
      await jest.runAllTimersAsync();
      expect(records()[101].openedAt).toBe(openedAt);
    });

    test('a page opened long after a restart does not inherit an old age', async () => {
      await startWorker({
        tabs: [page(100, 'https://x.com')],
        times: { 5: { openedAt: ago(49), url: OLD } },
      });
      jest.advanceTimersByTime(HOUR);
      await listener(chrome.tabs.onCreated)(page(101, OLD));
      await jest.runAllTimersAsync();
      expect(records()[101].openedAt).toBe(Date.now());
    });

    test('closing the last window keeps ages for a later restore', async () => {
      const openedAt = ago(49);
      await startWorker({ tabs: [page(1, OLD)], times: { 1: { openedAt, url: OLD } } });
      chrome.tabs.query.mockResolvedValue([]);
      await listener(chrome.tabs.onRemoved)(1, { windowId: 1, isWindowClosing: true });
      jest.advanceTimersByTime(HOUR);
      chrome.tabs.query.mockResolvedValue([page(101, OLD)]);
      await listener(chrome.tabs.onCreated)(page(101, OLD));
      await jest.runAllTimersAsync();
      expect(records()).toEqual({ 101: { openedAt, url: OLD } });
    });

    test('simultaneous tab events do not lose records', async () => {
      await startWorker({ tabs: [page(100, 'https://x.com')] });
      const onCreated = listener(chrome.tabs.onCreated);
      await Promise.all([1, 2, 3, 4, 5].map((id) => onCreated(page(id, `https://${id}.com`))));
      await jest.runAllTimersAsync();
      expect(Object.keys(records())).toEqual(['1', '2', '3', '4', '5', '100']);
    });

    test('navigation keeps the age and closing drops the record', async () => {
      const openedAt = ago(5);
      await startWorker({ tabs: [page(1, OLD)], times: { 1: { openedAt, url: OLD } } });
      await listener(chrome.tabs.onUpdated)(1, { url: 'https://b.com' });
      expect(records()).toEqual({ 1: { openedAt, url: 'https://b.com' } });
      await listener(chrome.tabs.onRemoved)(1, { windowId: 1, isWindowClosing: false });
      expect(records()).toEqual({});
    });

    test('a worker start does not reset a running alarm', async () => {
      await startWorker({ alarm: { name: 'checkOldTabs', periodInMinutes: 60 } });
      await listener(chrome.runtime.onStartup)();
      expect(chrome.alarms.create).not.toHaveBeenCalled();
      expect(chrome.alarms.clear).not.toHaveBeenCalled();
    });

    test('changing the settings schedules a check a minute later', async () => {
      await startWorker({ alarm: { name: 'checkOldTabs', periodInMinutes: 60 } });
      await listener(chrome.storage.onChanged)({ maxTabAgeHours: {} }, 'sync');
      expect(chrome.alarms.create).toHaveBeenCalledWith('checkOldTabs', { delayInMinutes: 1, periodInMinutes: 60 });
    });

    test('tab bookkeeping does not clear the badge', async () => {
      await startWorker();
      await listener(chrome.storage.onChanged)({ tabOpenTimes: {} }, 'local');
      expect(chrome.action.setBadgeText).not.toHaveBeenCalled();
    });
  });
});
