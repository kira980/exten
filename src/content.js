// ISOLATED-world bridge: page <-> extension service worker.
const TAG = 'CRMREC';

function pushConfig(cfg) {
  window.postMessage({ tag: TAG, type: 'CONFIG', recording: cfg.recording, label: cfg.label }, '*');
}

chrome.storage.local.get(['recording', 'label'], (cfg) => {
  pushConfig({ recording: !!cfg.recording, label: cfg.label || '' });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if ('recording' in changes || 'label' in changes) {
    chrome.storage.local.get(['recording', 'label'], (cfg) => {
      pushConfig({ recording: !!cfg.recording, label: cfg.label || '' });
    });
  }
});

window.addEventListener('message', (ev) => {
  if (ev.source !== window || !ev.data || ev.data.tag !== TAG) return;
  if (ev.data.type === 'ENTRY') {
    try {
      chrome.runtime.sendMessage({ type: 'ENTRY', entry: ev.data.entry });
    } catch (_) { /* service worker restarting */ }
  } else if (ev.data.type === 'RECIPE_RESULT') {
    try { chrome.runtime.sendMessage(ev.data); } catch (_) {}
  }
});

// Popup -> page (recipe replay).
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'RUN_RECIPE') {
    window.postMessage({ tag: TAG, type: 'RUN_RECIPE', recipe: msg.recipe, data: msg.data, runId: msg.runId }, '*');
    sendResponse({ dispatched: true });
  }
  return false;
});
