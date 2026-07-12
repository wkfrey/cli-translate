// CLI Translate — MV3 service worker.
// Toolbar click injects hud.js (the bottom-right quick panel); the HUD's
// buttons message back here to run text translation (inject content.js),
// image translation (capture + /translate-image), or open the console.
// Network calls to the local proxy run here so page CSP can't block them.
//
// Permissions note: the icon click grants activeTab, which covers both the
// script injections and captureVisibleTab on that page. After a navigation
// the grant expires — HUD actions then fail and we push a
// "請重新點擊工具列圖示" hint to the HUD status line.

const DEFAULT_SERVER = "http://127.0.0.1:8791";
const DEFAULT_TARGET = "zh-TW";

function getSettings() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(["server", "target"], (items) => {
        resolve({
          server: (items && items.server) || DEFAULT_SERVER,
          target: (items && items.target) || DEFAULT_TARGET,
        });
      });
    } catch (e) {
      resolve({ server: DEFAULT_SERVER, target: DEFAULT_TARGET });
    }
  });
}

function hudStatus(tabId, text, isError) {
  try {
    chrome.tabs.sendMessage(tabId, { type: "cli-hud-status", text, error: !!isError });
  } catch (_) { /* tab gone */ }
}

function isPermissionError(e) {
  return /permission|activeTab|cannot access|cannot be captured|denied|not in effect/i.test(String(e));
}

// ---- toolbar icon: summon the HUD (idempotent; re-click re-shows it) ----
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || !/^https?:/.test(tab.url || "")) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["hud.js"],
    });
  } catch (e) {
    console.error("HUD inject failed:", e);
  }
});

// ---- image mode (from HUD): inject content-image.js -> capture -> /translate-image ----
// Tabs with an image translation still in flight. Re-triggering 翻譯畫面 while
// one is running is ignored: content-image.js now always (re)translates the
// current screen, so overlapping runs would otherwise stack overlays / strand
// the "翻譯中…" badge if an older response landed after a newer clear.
const imageInFlight = new Set();

async function runImageTranslation(tab) {
  if (imageInFlight.has(tab.id)) return; // a run is already in progress for this tab
  imageInFlight.add(tab.id);
  try {
    // content-image.js (re)translates the current screen on every run — clears
    // any overlays left from a previous screen, then prepares this capture.
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content-image.js"],
    });

    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    // Hand the full frame to the page: it detects the main <img>/<canvas>
    // and canvas-crops it (crop mode — overlays anchored to the image) or
    // passes the frame through (frame mode — old fixed overlays). Sending
    // only the main image to the model fixes the bbox baseline drift
    // (bbox_exp: full-frame median error 296% vs cropped 142%).
    const cropResp = await chrome.tabs.sendMessage(tab.id, { type: "cli-img-crop", dataUrl });
    if (!cropResp || cropResp.error || typeof cropResp.image_b64 !== "string") {
      throw new Error((cropResp && cropResp.error) || "crop failed");
    }
    const image_b64 = cropResp.image_b64;
    const { server, target } = await getSettings();
    const r = await fetch(`${server}/translate-image`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image_b64,
        media_type: "image/png",
        target,
        url: tab.url,
        title: tab.title,
      }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    chrome.tabs.sendMessage(tab.id, {
      type: "cli-img-render",
      regions: data.regions || [],
      failed: !!data.failed,
      error: data.error || "",
    });
  } catch (e) {
    console.error("cli-translate image mode failed:", e);
    if (isPermissionError(e)) {
      // activeTab grant expired (navigation since the icon click)
      hudStatus(tab.id, "請重新點擊工具列圖示", true);
    } else {
      hudStatus(tab.id, `失敗：${String(e)}`, true);
    }
  } finally {
    imageInFlight.delete(tab.id);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "open-console") {
    chrome.tabs.create({ url: chrome.runtime.getURL("console.html") });
    return false;
  }

  if (msg?.type === "hud-translate-text") {
    const tab = sender?.tab;
    if (tab?.id) {
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ["content.js"] })
        .catch((e) => {
          console.error("content.js inject failed:", e);
          hudStatus(tab.id, isPermissionError(e) ? "請重新點擊工具列圖示" : `失敗：${String(e)}`, true);
        });
    }
    return false;
  }

  if (msg?.type === "hud-translate-image") {
    if (sender?.tab?.id) runImageTranslation(sender.tab);
    return false;
  }

  if (msg?.type !== "translate") return;

  (async () => {
    const { server } = await getSettings();
    try {
      const r = await fetch(`${server}/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          texts: msg.texts,
          target: msg.target,
          url: msg.url,
          title: msg.title,
          seqs: msg.seqs,
        }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      // failed_indices: indices of texts the server fell back to source on
      // (e.g. quota exhausted); content.js skips render/mark for those.
      sendResponse({ translations: data.translations, failed_indices: data.failed_indices || [] });
    } catch (e) {
      sendResponse({ error: String(e) });
    }
  })();
  return true; // keep the message channel open for the async response
});
