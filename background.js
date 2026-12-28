const DEFAULTS = {
  maxWindows: 1,
  maxTabs: 20,
  enabled: true,
  notifyBlocked: true,
  autoCloseTabs: false,
  maxTabAgeHours: 48,
};

async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function getNormalWindows() {
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return all.filter((w) => !w.incognito);
}

// Chrome unpins a tab when it moves to another window, so moved tabs that were
// pinned have to be pinned again.
async function restorePins(tabs) {
  for (const tab of tabs.filter((t) => t.pinned)) {
    try {
      await chrome.tabs.update(tab.id, { pinned: true });
    } catch (_) {
      // Tab may have already closed — ignore.
    }
  }
}

// ── Window / tab enforcement ──────────────────────────────────────────────────

// Redirect extra windows: move their tabs into the oldest existing window.
chrome.windows.onCreated.addListener(async (newWindow) => {
  if (newWindow.type !== 'normal' || newWindow.incognito) return;

  const settings = await getSettings();
  if (!settings.enabled) return;

  const normalWindows = await getNormalWindows();
  if (normalWindows.length <= settings.maxWindows) return;

  // Target = oldest window (lowest ID) that is not the new one.
  const targetWindow = normalWindows
    .filter((w) => w.id !== newWindow.id)
    .sort((a, b) => a.id - b.id)[0];

  if (!targetWindow) return;

  // Brief wait for the new window's tabs to finish initializing.
  await new Promise((resolve) => setTimeout(resolve, 150));

  const tabs = await chrome.tabs.query({ windowId: newWindow.id });
  const activeTab = tabs.find((t) => t.active) ?? tabs[0];

  let movedCount = 0;
  for (const tab of tabs) {
    try {
      await chrome.tabs.move(tab.id, { windowId: targetWindow.id, index: -1 });
      movedCount++;
    } catch (_) {
      // Tab may have already closed or moved — ignore.
    }
  }
  await restorePins(tabs);

  try {
    await chrome.windows.remove(newWindow.id);
  } catch (_) {
    // Window may have already closed — ignore.
  }

  await chrome.windows.update(targetWindow.id, { focused: true });

  // Switch to whichever tab was active in the blocked window.
  if (activeTab) {
    try {
      await chrome.tabs.update(activeTab.id, { active: true });
    } catch (_) {}
  }

  if (settings.notifyBlocked && movedCount > 0) {
    notify(
      'Window blocked',
      `Opened ${movedCount} tab${movedCount > 1 ? 's' : ''} in your existing window instead.`
    );
  }
});

// After a merge the target window may hold more tabs than maxTabs.
// This map remembers that post-merge count so those tabs are not
// treated as a violation — only truly new tabs beyond the baseline
// are blocked. The baseline is cleared once the user closes tabs
// back below maxTabs.
const mergeBaselines = new Map(); // windowId → tab count at merge time

// Enforce per-window tab limit and record tab open times.
chrome.tabs.onCreated.addListener(async (tab) => {
  // Never block or track the extension's own pages (options, popup).
  const url = tab.pendingUrl || tab.url || '';
  if (url.startsWith('chrome-extension://')) return;

  // Record when this tab was opened so the age-cleanup alarm can use it.
  recordTabOpenTime(tab);

  // Pinned tabs (e.g. restored at startup) are never closed.
  if (tab.pinned) return;

  const settings = await getSettings();
  if (!settings.enabled || settings.maxTabs <= 0) return;

  const tabs = await chrome.tabs.query({ windowId: tab.windowId });
  const baseline = mergeBaselines.get(tab.windowId) ?? 0;
  const effectiveLimit = Math.max(settings.maxTabs, baseline);

  if (tabs.length <= effectiveLimit) return;

  try {
    await chrome.tabs.remove(tab.id);
  } catch (_) {
    // Tab may have already closed — ignore.
  }

  if (settings.notifyBlocked) {
    notify('Tab blocked', `Tab limit of ${settings.maxTabs} reached. Close a tab to open a new one.`);
  }

  await flashBadge();
});

// Once the user closes tabs below maxTabs the merge baseline is no longer needed.
// Also clean up the stored open-time for removed tabs.
chrome.tabs.onRemoved.addListener(async (tabId, { windowId, isWindowClosing }) => {
  // Clean up merge baseline.
  if (mergeBaselines.has(windowId)) {
    const settings = await getSettings();
    const tabs = await chrome.tabs.query({ windowId });
    if (tabs.length < settings.maxTabs) {
      mergeBaselines.delete(windowId);
    }
  }

  await forgetTabOpenTime(tabId, windowId, isWindowClosing);
});

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon48.png',
    title,
    message,
  });
}

async function flashBadge() {
  await chrome.action.setBadgeText({ text: '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
  setTimeout(async () => {
    await chrome.action.setBadgeText({ text: '' });
  }, 2500);
}

// Keep badge clear when settings change, and reschedule cleanup alarm if needed.
chrome.storage.onChanged.addListener(async (changes, areaName) => {
  // storage.local holds tab open times and changes on every tab event.
  if (areaName !== 'sync') return;
  await chrome.action.setBadgeText({ text: '' });
  if ('autoCloseTabs' in changes || 'maxTabAgeHours' in changes) {
    await scheduleTabCleanup({ restart: true });
  }
});

// Merge all normal windows into the oldest one, ordering tabs by creation time (tab ID).
async function mergeAllWindows() {
  const normalWindows = await getNormalWindows();
  if (normalWindows.length <= 1) return { windowsMerged: 0, tabsMoved: 0 };

  normalWindows.sort((a, b) => a.id - b.id);
  const targetWindow = normalWindows[0];

  // Collect every tab from every window, then sort by tab.id (ascending = creation order).
  const tabGroups = await Promise.all(
    normalWindows.map((w) => chrome.tabs.query({ windowId: w.id }))
  );
  const allTabs = tabGroups.flat().sort((a, b) => a.id - b.id);

  // Move each tab into the target window at the correct sequential position.
  let tabsMoved = 0;
  for (let i = 0; i < allTabs.length; i++) {
    try {
      await chrome.tabs.move(allTabs[i].id, { windowId: targetWindow.id, index: i });
      tabsMoved++;
    } catch (_) {
      // Tab may have closed mid-merge — ignore.
    }
  }
  await restorePins(allTabs);

  // Close any now-empty extra windows.
  const windowsMerged = normalWindows.length - 1;
  for (const w of normalWindows.slice(1)) {
    try {
      await chrome.windows.remove(w.id);
    } catch (_) {}
  }

  await chrome.windows.update(targetWindow.id, { focused: true });

  // Record how many tabs ended up in the merged window so the tab-limit
  // listener can grandfather them in (tabs from merging are not violations).
  const finalTabs = await chrome.tabs.query({ windowId: targetWindow.id });
  const settings = await getSettings();
  if (finalTabs.length > settings.maxTabs) {
    mergeBaselines.set(targetWindow.id, finalTabs.length);
  }

  return { windowsMerged, tabsMoved };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action === 'mergeAllWindows') {
    mergeAllWindows().then(sendResponse);
    return true;
  }
});

// ── Tab age cleanup ───────────────────────────────────────────────────────────

// storage.local.tabOpenTimes:   { [tabId]: { openedAt, url } }
// storage.local.orphanTabTimes: { expiresAt, items: [{ openedAt, url }] }
//
// Chrome gives restored tabs new IDs after a restart, so records whose tab is
// gone become "orphans", which restored tabs claim back by URL. Orphans expire
// so that a page opened much later doesn't inherit an old tab's age.

const CLEANUP_ALARM = 'checkOldTabs';
const ORPHAN_TTL_MS = 10 * 60 * 1000;

let trackingQueue = Promise.resolve();
let reconciled = false; // once per service-worker start

// Run changes to the records one at a time; concurrent read-modify-writes
// would overwrite each other.
function updateTracking(change) {
  const run = trackingQueue.then(async () => {
    const stored = await chrome.storage.local.get(['tabOpenTimes', 'orphanTabTimes']);
    const state = {
      records: stored.tabOpenTimes || {},
      orphans: stored.orphanTabTimes || { expiresAt: 0, items: [] },
    };
    if (!reconciled) reconciled = await reconcile(state);
    await change?.(state);
    await chrome.storage.local.set({
      tabOpenTimes: state.records,
      orphanTabTimes: state.orphans,
    });
    return state.records;
  });
  trackingQueue = run.catch((err) => console.error('Tab age tracking failed:', err));
  return run;
}

function getTabUrl(tab) {
  return tab.url || tab.pendingUrl || '';
}

// Remove and return the oldest unexpired open time saved for this URL.
function claimOrphan(orphans, url) {
  if (!url || Date.now() > orphans.expiresAt) return undefined;
  const matches = orphans.items.filter((o) => o.url === url);
  if (matches.length === 0) return undefined;
  const oldest = matches.reduce((a, b) => (b.openedAt < a.openedAt ? b : a));
  orphans.items.splice(orphans.items.indexOf(oldest), 1);
  return oldest.openedAt;
}

function trackTab({ records, orphans }, tab) {
  if (tab.incognito) return; // never write private URLs to disk
  const url = getTabUrl(tab);
  const existing = records[tab.id];
  if (existing) {
    // Versions up to 1.0.0 stored a bare timestamp.
    const openedAt = typeof existing === 'number' ? existing : existing.openedAt;
    records[tab.id] = { openedAt, url: url || existing.url || '' };
  } else {
    records[tab.id] = { openedAt: claimOrphan(orphans, url) ?? Date.now(), url };
  }
}

// Match the records to the tabs that are actually open. Returns false if there
// are no tabs yet, in which case the records must be left alone.
async function reconcile(state) {
  const tabs = await chrome.tabs.query({});
  if (tabs.length === 0) return false;

  const openIds = new Set(tabs.map((tab) => String(tab.id)));
  const lost = [];
  for (const [id, record] of Object.entries(state.records)) {
    if (openIds.has(id)) continue;
    if (record.url) lost.push(record);
    delete state.records[id];
  }

  if (Date.now() > state.orphans.expiresAt) state.orphans.items = [];
  if (lost.length > 0) {
    state.orphans.items.push(...lost);
    state.orphans.expiresAt = Date.now() + ORPHAN_TTL_MS;
  }

  for (const tab of tabs) trackTab(state, tab);
  return true;
}

function recordTabOpenTime(tab) {
  return updateTracking((state) => trackTab(state, tab));
}

async function forgetTabOpenTime(tabId, windowId, isWindowClosing) {
  if (isWindowClosing) {
    // Closing the last window can be how the browser is quit. Keep the records
    // so the tabs can reclaim them if Chrome restores the session.
    const others = (await getNormalWindows()).filter((w) => w.id !== windowId);
    if (others.length === 0) {
      reconciled = false;
      return;
    }
  }
  await updateTracking(({ records }) => {
    delete records[tabId];
  });
}

// Navigation doesn't change a tab's age, but restarts match on the latest URL.
chrome.tabs.onUpdated.addListener(async (tabId, { url }) => {
  if (!url) return;
  await updateTracking(({ records, orphans }) => {
    const record = records[tabId];
    if (!record) return;
    // The URL can be unknown when a restored tab is first reported.
    if (!record.url) record.openedAt = claimOrphan(orphans, url) ?? record.openedAt;
    record.url = url;
  });
});

chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  await updateTracking(({ records }) => {
    if (!records[removedTabId]) return;
    records[addedTabId] = records[removedTabId];
    delete records[removedTabId];
  });
});

async function findOrCreateBookmarkFolder(title) {
  const results = await chrome.bookmarks.search({ title });
  const existing = results.find((b) => b.title === title && !b.url);
  if (existing) return existing.id;
  const folder = await chrome.bookmarks.create({ title });
  return folder.id;
}

async function closeOldTabs() {
  const settings = await getSettings();
  if (!settings.autoCloseTabs) return;

  const thresholdMs = settings.maxTabAgeHours * 60 * 60 * 1000;
  const now = Date.now();

  const records = await updateTracking();

  // Pinned tabs, the tab showing in each window, and extension/browser-internal
  // pages are never touched.
  const allTabs = await chrome.tabs.query({ pinned: false });
  const toClose = allTabs.filter((tab) => {
    if (tab.active) return false;
    const url = getTabUrl(tab);
    if (url.startsWith('chrome-extension://') || url.startsWith('chrome://')) return false;
    if (!url || url === 'about:blank' || url === 'about:newtab') return false;
    const record = records[tab.id];
    return record !== undefined && now - record.openedAt >= thresholdMs;
  });

  if (toClose.length === 0) return;

  const folderId = await findOrCreateBookmarkFolder('Closed Tabs');
  let closedCount = 0;
  for (const tab of toClose) {
    try {
      // If the bookmark can't be saved, this throws and the tab stays open.
      await chrome.bookmarks.create({
        parentId: folderId,
        title: tab.title || getTabUrl(tab),
        url: getTabUrl(tab),
      });
      await chrome.tabs.remove(tab.id);
      closedCount++;
    } catch (err) {
      console.warn('Could not close old tab:', err);
    }
  }

  if (settings.notifyBlocked && closedCount > 0) {
    notify(
      'Old tabs closed',
      `${closedCount} tab${closedCount > 1 ? 's' : ''} older than ${settings.maxTabAgeHours}h were bookmarked under "Closed Tabs" and closed.`
    );
  }
}

// Leave a running alarm alone unless settings changed: recreating it on every
// browser start restarts its countdown, so short sessions would never reach it.
async function scheduleTabCleanup({ restart = false } = {}) {
  const settings = await getSettings();
  if (!settings.autoCloseTabs) {
    await chrome.alarms.clear(CLEANUP_ALARM);
    return;
  }
  if (!restart && (await chrome.alarms.get(CLEANUP_ALARM))) return;
  await chrome.alarms.create(CLEANUP_ALARM, { delayInMinutes: 1, periodInMinutes: 60 });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === CLEANUP_ALARM) await closeOldTabs();
});

// These events wake the service worker on install and browser start.
chrome.runtime.onInstalled.addListener(() => scheduleTabCleanup());
chrome.runtime.onStartup.addListener(() => scheduleTabCleanup());

// Alarms aren't guaranteed to survive a restart, and tabs may already be open,
// so check both whenever the service worker starts.
scheduleTabCleanup();
updateTracking();
