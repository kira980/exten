// Stores captured entries. Kept in chrome.storage.local so a service-worker
// restart mid-recording does not lose the session.
const MAX_ENTRIES = 3000;

let queue = [];
let flushTimer = null;

async function flush() {
  flushTimer = null;
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  const { entries = [] } = await chrome.storage.local.get('entries');
  const next = entries.concat(batch);
  if (next.length > MAX_ENTRIES) next.splice(0, next.length - MAX_ENTRIES);
  await chrome.storage.local.set({ entries: next });
}

function scheduleFlush() {
  if (!flushTimer) flushTimer = setTimeout(flush, 400);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === 'ENTRY') {
    const e = msg.entry;
    e.id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    e.tabId = sender.tab ? sender.tab.id : null;
    queue.push(e);
    scheduleFlush();
    return false;
  }

  if (msg.type === 'GET_ENTRIES') {
    flush().then(() => chrome.storage.local.get('entries'))
      .then((d) => sendResponse({ entries: d.entries || [] }));
    return true;
  }

  if (msg.type === 'CLEAR') {
    queue = [];
    chrome.storage.local.set({ entries: [] }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'RECIPE_RESULT') {
    chrome.storage.local.set({ lastRecipeResult: msg });
    return false;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ recording: false, label: '', entries: [] });
});
