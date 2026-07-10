// CLI Translate — MV3 service worker.
// Toolbar click injects content.js (toggle behaviour lives there).
// Network calls to the local proxy run here so page CSP can't block them.

const SERVER = "http://127.0.0.1:8791";

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || !/^https?:/.test(tab.url || "")) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    });
  } catch (e) {
    console.error("inject failed:", e);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "translate") return;
  fetch(`${SERVER}/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ texts: msg.texts, target: msg.target }),
  })
    .then(async (r) => {
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      sendResponse({ translations: data.translations });
    })
    .catch((e) => sendResponse({ error: String(e) }));
  return true; // keep the message channel open for the async response
});
