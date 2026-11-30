(() => {
try {
if (window.__aiTranslateContentLoaded) {
  return;
}
window.__aiTranslateContentLoaded = true;

// X's current layout puts lang on the original post text.
const X_TEXT_ATTRIBUTES_SELECTOR = "div[lang][dir]";
const X_ARTICLE_TEXT_CANDIDATE = `article ${X_TEXT_ATTRIBUTES_SELECTOR}`;
const X_ARTICLE_TEXT_SELECTOR = `${X_ARTICLE_TEXT_CANDIDATE}.whitespace-pre-wrap`;
const X_LEGACY_TEXT_SELECTOR = '[data-testid="tweetText"]';
const X_POST_TEXT_SELECTOR = `${X_LEGACY_TEXT_SELECTOR}, ${X_ARTICLE_TEXT_SELECTOR}`;
const YOUTUBE_COMMENT_TEXT_SELECTOR = [
  "ytd-comment-thread-renderer #content-text",
  "ytd-comment-view-model #content-text",
  "ytd-comment-renderer #content-text"
].join(", ");
const INLINE_TRANSLATION_HOST_MATCHERS = [
  /(^|\.)x\.com$/i,
  /(^|\.)twitter\.com$/i,
  /(^|\.)youtube\.com$/i
];
const TRANSLATE_BTN_CLASS = "ai-translate-btn";
const TRANSLATE_RESULT_CLASS = "ai-translate-result";
const INLINE_CONTROL_SELECTOR = `button.${TRANSLATE_BTN_CLASS}[data-ai-translate="button"], div.${TRANSLATE_RESULT_CLASS}[data-ai-translate="result"]`;
const INLINE_CURRENT_CONTROL_ATTRIBUTE = "data-ai-translate-inline-current";
const TRANSLATE_LOADING_CLASS = "ai-translate-loading";
const SEND_MESSAGE_RETRY_DELAY_MS = 180;
const SEND_MESSAGE_MAX_RETRIES = 1; // 1 retry after the initial attempt (2 attempts total)
const SELECTION_STREAM_TIMEOUT_MS = 45000;
const DEFAULT_CONFIG = {
  targetLang: "en",
  uiLang: "en",
  overlayMode: "center",
  overlayDuration: 6,
  selectionShortcut: false,
  enableXInlineTranslation: true,
  enableYoutubeInlineTranslation: true,
  enableXAutoTranslation: false,
  enableYoutubeAutoTranslation: false
};
const SCRIPT_DOMINANCE_THRESHOLD = 0.7;
const CONTENT_STRINGS_FALLBACK = {
  selectionTitle: "Translate selected text",
  buttonIdle: "Translate text",
  buttonLoading: "Translating...",
  buttonDone: "Done",
  errorPrefix: "Error"
};

let currentConfig = { ...DEFAULT_CONFIG };
let selectionButton = null;
let selectionPreparation = null;
let selectionPrepToken = 0;
let selectionPreparing = false;
let lastSelectionText = "";
let lastSelectionAnchor = { left: 0, top: 0 };
let selectionTimer = null;
let isMouseSelecting = false;
let streamSeq = 0;
const inlineStreams = new Map();
const inlineControls = new WeakMap();
const inlineControlOwners = new WeakMap();
const inlineLanguageDetection = new WeakMap();
const INLINE_STREAM_TIMEOUT_MS = 45000;
const AUTO_TRANSLATION_MAX_CONCURRENT = 2;
const autoTranslationQueue = [];
let autoTranslationVisibleTargets = new WeakSet();
const autoTranslationPending = new WeakMap();
let autoTranslationObserver = null;
let autoTranslationActive = 0;
let autoTranslationGeneration = 0;
let inlineObserver = null;
let inlineScanScheduled = false;
let pendingInlineTargets = new Set();
let activeSelectionRequestId = null;
let activeSelectionTimeoutId = null;
let overlayEl = null;
let overlayContentEl = null;
let overlayActionsEl = null;
let overlayTimer = null;
let overlayLoadingTimer = null;
let overlayLoadingRequestId = null;
let overlayLoadingFrame = 0;
let extensionContextLost = false;
let configRequestGeneration = 0;
let contentConfigLoaded = false;
let endpointRefreshPending = false;

function isInlineTranslationHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return INLINE_TRANSLATION_HOST_MATCHERS.some((matcher) => matcher.test(host));
}

const currentHostname = window.location.hostname;
const isXInlinePage = /(^|\.)x\.com$/i.test(currentHostname)
  || /(^|\.)twitter\.com$/i.test(currentHostname);
const isYoutubeInlinePage = /(^|\.)youtube\.com$/i.test(currentHostname);
const INLINE_TRANSLATION_TEXT_SELECTOR = isXInlinePage ? X_POST_TEXT_SELECTOR : YOUTUBE_COMMENT_TEXT_SELECTOR;
const DETACHED_INLINE_TEXT_SELECTOR = isXInlinePage
  ? `${X_LEGACY_TEXT_SELECTOR}, ${X_TEXT_ATTRIBUTES_SELECTOR}, [data-ai-translate]`
  : "#content-text, [data-ai-translate]";
const shouldRunInlineTranslation = isInlineTranslationHost(currentHostname);

function isContextInvalidationError(err) {
  const message = String(err?.message || err || "");
  return message.includes("Extension context invalidated");
}

function getRuntimeSafe() {
  if (extensionContextLost) return null;
  try {
    if (typeof chrome === "undefined" || !chrome?.runtime) {
      return null;
    }
    return chrome.runtime;
  } catch (err) {
    if (isContextInvalidationError(err)) {
      extensionContextLost = true;
    }
    return null;
  }
}

function isExtensionContextValid() {
  const runtime = getRuntimeSafe();
  return Boolean(runtime && runtime.id);
}

function getExtensionUrlSafe(path) {
  const runtime = getRuntimeSafe();
  if (!runtime || !runtime.id) return "";
  try {
    return runtime.getURL(path);
  } catch (err) {
    if (isContextInvalidationError(err)) {
      extensionContextLost = true;
    }
    return "";
  }
}

function isRecoverableRuntimeMessage(message) {
  const msg = String(message || "").toLowerCase();
  return (
    msg.includes("could not establish connection") ||
    msg.includes("receiving end does not exist")
  );
}

function isPortClosedMessage(message) {
  const msg = String(message || "").toLowerCase();
  return msg.includes("message port closed") && msg.includes("response");
}

function formatActionableError(strings, err) {
  const msg = String(err?.message || err || "");
  const lowerMsg = msg.toLowerCase();
  if (
    lowerMsg.includes("extension context unavailable") ||
    lowerMsg.includes("extension context invalidated")
  ) {
    return `${strings.errorPrefix}: ${strings.extensionContextUnavailable || msg}`;
  }
  if (isRecoverableRuntimeMessage(msg)) {
    return `${strings.errorPrefix}: ${strings.temporaryConnectionIssue || msg}`;
  }
  return `${strings.errorPrefix}: ${msg}`;
}

function sendMessageSafe(message, callback, attempt = 0) {
  const runtime = getRuntimeSafe();
  if (!runtime || !runtime.id) {
    if (typeof callback === "function") {
      callback(new Error("Extension context unavailable"));
    }
    return false;
  }
  try {
    runtime.sendMessage(message, (response) => {
      try {
        const lastError = chrome?.runtime?.lastError;
        if (lastError) {
          const msg = String(lastError.message || "");
          const isStreamMessage = message?.action === "translateStream";
          if (isStreamMessage && isPortClosedMessage(msg)) {
            if (typeof callback === "function") {
              callback(null, response);
            }
            return;
          }
          if (isRecoverableRuntimeMessage(msg) && attempt < SEND_MESSAGE_MAX_RETRIES) {
            setTimeout(() => {
              sendMessageSafe(message, callback, attempt + 1);
            }, SEND_MESSAGE_RETRY_DELAY_MS);
            return;
          }
          if (typeof callback === "function") {
            callback(new Error(msg || "Failed to send message"));
          }
          return;
        }
      } catch (err) {
        if (typeof callback === "function") {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }
      if (typeof callback === "function") {
        callback(null, response);
      }
    });
    return true;
  } catch (err) {
    if (isContextInvalidationError(err)) {
      extensionContextLost = true;
      if (typeof callback === "function") {
        callback(new Error("Extension context invalidated"));
      }
      return false;
    }
    if (typeof callback === "function") {
      callback(err instanceof Error ? err : new Error(String(err)));
    }
    return false;
  }
}

function clearInlineStreamState(requestId, success = false) {
  const entry = inlineStreams.get(requestId);
  if (!entry) return;
  if (entry.timeoutId) {
    clearTimeout(entry.timeoutId);
  }
  inlineStreams.delete(requestId);
  const onComplete = entry.onComplete;
  entry.onComplete = null;
  onComplete?.(success);
}

function armInlineStreamTimeout(requestId) {
  const entry = inlineStreams.get(requestId);
  if (!entry) return;
  if (entry.timeoutId) {
    clearTimeout(entry.timeoutId);
  }
  entry.timeoutId = setTimeout(() => {
    const current = inlineStreams.get(requestId);
    if (!current) return;
    const { result, btn, strings } = current;
    if (btn) {
      btn.classList.remove(TRANSLATE_LOADING_CLASS);
      btn.textContent = strings.buttonIdle;
    }
    result.textContent = `${strings.errorPrefix}: timeout`;
    result.style.display = "block";
    clearInlineStreamState(requestId);
  }, INLINE_STREAM_TIMEOUT_MS);
}

// Start in the document that received the click, without a service-worker
// round trip before Translator.create() checks transient user activation.
async function startManualLocalTranslation(request, isActive, strings, preparation, languageHint = "") {
  const { requestId, target, text, sourceLang, targetLang } = request;
  const update = (text, done, error = false) => {
    if (!isActive()) return;
    const displayText = error && target === "overlay" ? `${strings.errorPrefix}: ${text}` : text;
    applyStreamUpdate({ requestId, target, text: displayText, done, error });
    if (done) {
      // Only the worker may write translation history. No source text is sent.
      sendMessageSafe({ action: "recordLocalTranslation", text, error });
    }
  };
  try {
    if (!isExtensionContextValid() || !globalThis.AITranslateLanguage) {
      throw new Error("Local translation is unavailable. Reload this page or use Quick Translate in the popup.");
    }
    const translated = await (preparation || globalThis.AITranslateLanguage.createManualTranslationPreparation()).translate(
      text, sourceLang, targetLang,
      (progress) => update(`${strings.buttonLoading} ${Math.round(progress * 100)}%`, false),
      languageHint
    );
    update(translated, true);
  } catch (err) {
    update(err?.message || String(err), true, true);
  }
}

function ensureSelectionButton() {
  if (selectionButton) return selectionButton;
  const btn = document.createElement("button");
  btn.className = "ai-translate-selection-btn";
  btn.type = "button";
  btn.textContent = "";
  const selectionStrings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
  btn.title = selectionStrings.selectionTitle;
  const img = document.createElement("img");
  img.alt = "";
  const iconUrl = getExtensionUrlSafe("icon16.png");
  if (iconUrl) {
    img.src = iconUrl;
  }
  btn.appendChild(img);
  btn.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const text = lastSelectionText.trim();
    if (!text) return;
    btn.classList.add(TRANSLATE_LOADING_CLASS);
    const strings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
    showGlobalOverlay(strings.buttonLoading, false);
    const requestId = `selection-${Date.now()}-${streamSeq++}`;
    activeSelectionRequestId = requestId;
    armSelectionTimeout(requestId, strings);
    const request = {
      action: "translateStream",
      requestId,
      target: "overlay",
      text,
      sourceLang: currentConfig.sourceLang || "auto",
      targetLang: currentConfig.targetLang || "en"
    };
    if (currentConfig.provider === "chrome") {
      startManualLocalTranslation(request, () => activeSelectionRequestId === requestId, strings, selectionPreparation);
      return;
    }
    const sent = sendMessageSafe(request, (err) => {
      if (!err || activeSelectionRequestId !== requestId) return;
      clearSelectionStreamState();
      showGlobalOverlay(formatActionableError(strings, err), true);
    });
    if (!sent && activeSelectionRequestId === requestId) {
      clearSelectionStreamState();
      showGlobalOverlay(formatActionableError(strings, new Error("Extension context unavailable")), true);
    }
  });
  document.body.appendChild(btn);
  selectionButton = btn;
  btn.disabled = selectionPreparing;
  return btn;
}

function setSelectionPreparing(preparing) {
  selectionPreparing = preparing;
  if (selectionButton) selectionButton.disabled = preparing;
}

function hideSelectionButton() {
  if (selectionButton) {
    selectionButton.style.display = "none";
  }
  selectionPreparation?.clear();
  selectionPrepToken += 1;
  setSelectionPreparing(false);
}

function prepareSelectionTranslation() {
  if (currentConfig.provider !== "chrome" || !globalThis.AITranslateLanguage || !lastSelectionText.trim()) {
    selectionPreparation?.clear();
    selectionPrepToken += 1;
    setSelectionPreparing(false);
    return;
  }
  selectionPreparation ||= globalThis.AITranslateLanguage.createManualTranslationPreparation();
  const entry = selectionPreparation.prepare(lastSelectionText.trim(), currentConfig.sourceLang || "auto", currentConfig.targetLang || "en");
  const token = ++selectionPrepToken;
  // Hold the button until the pair is prepared so the first click always
  // reaches Translator.create() inside its own activation.
  setSelectionPreparing(true);
  const settled = () => {
    if (token === selectionPrepToken) setSelectionPreparing(false);
  };
  entry.pending.then(settled, settled);
}

function clearSelectionStreamState() {
  if (activeSelectionTimeoutId) {
    clearTimeout(activeSelectionTimeoutId);
    activeSelectionTimeoutId = null;
  }
  if (selectionButton) {
    selectionButton.classList.remove(TRANSLATE_LOADING_CLASS);
  }
  activeSelectionRequestId = null;
}

function armSelectionTimeout(requestId, strings) {
  if (activeSelectionTimeoutId) {
    clearTimeout(activeSelectionTimeoutId);
  }
  activeSelectionTimeoutId = setTimeout(() => {
    if (activeSelectionRequestId !== requestId) return;
    clearSelectionStreamState();
    showGlobalOverlay(`${strings.errorPrefix}: timeout`, true);
  }, SELECTION_STREAM_TIMEOUT_MS);
}

function positionSelectionButton(rect) {
  const btn = ensureSelectionButton();
  const size = 16;
  const padding = 6;
  const left = Math.min(window.innerWidth - size - 4, rect.right + padding);
  const top = Math.max(4, rect.top - 2);
  if (Math.abs(left - lastSelectionAnchor.left) < 2 && Math.abs(top - lastSelectionAnchor.top) < 2) {
    // Keep the button visible even when anchor hasn't moved.
    btn.style.display = "block";
    return;
  }
  lastSelectionAnchor = { left, top };
  btn.style.left = `${left}px`;
  btn.style.top = `${top}px`;
  btn.style.display = "block";
}

function getLocaleStrings(lang) {
  try {
    const i18n = window.AITranslateI18n;
    if (i18n && typeof i18n.getContentStrings === "function") {
      return i18n.getContentStrings(lang);
    }
  } catch (err) {
    // Ignore and use fallback.
  }
  return CONTENT_STRINGS_FALLBACK;
}

function createTranslateButton() {
  const btn = document.createElement("button");
  btn.className = TRANSLATE_BTN_CLASS;
  btn.type = "button";
  btn.textContent = "Translate";
  btn.title = "Translate with AI";
  btn.dataset.aiTranslate = "button";
  return btn;
}

function createResultContainer() {
  const result = document.createElement("div");
  result.className = TRANSLATE_RESULT_CLASS;
  result.style.display = "none";
  result.dataset.aiTranslate = "result";
  return result;
}

function getScriptBuckets(text) {
  const buckets = {
    latin: 0,
    cyrillic: 0,
    arabic: 0,
    hebrew: 0,
    greek: 0,
    thai: 0,
    hangul: 0,
    hiragana: 0,
    katakana: 0,
    cjk: 0
  };
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (!code) continue;
    if ((code >= 0x0041 && code <= 0x024f) || (code >= 0x1e00 && code <= 0x1eff)) {
      buckets.latin += 1;
    } else if (code >= 0x0400 && code <= 0x052f) {
      buckets.cyrillic += 1;
    } else if (code >= 0x0600 && code <= 0x06ff) {
      buckets.arabic += 1;
    } else if (code >= 0x0590 && code <= 0x05ff) {
      buckets.hebrew += 1;
    } else if (code >= 0x0370 && code <= 0x03ff) {
      buckets.greek += 1;
    } else if (code >= 0x0e00 && code <= 0x0e7f) {
      buckets.thai += 1;
    } else if (code >= 0xac00 && code <= 0xd7af) {
      buckets.hangul += 1;
    } else if (code >= 0x3040 && code <= 0x309f) {
      buckets.hiragana += 1;
    } else if (code >= 0x30a0 && code <= 0x30ff) {
      buckets.katakana += 1;
    } else if (code >= 0x4e00 && code <= 0x9fff) {
      buckets.cjk += 1;
    }
  }
  return buckets;
}

function dominantScript(text) {
  const buckets = getScriptBuckets(text);
  let maxKey = "latin";
  let maxVal = 0;
  let total = 0;
  for (const [key, val] of Object.entries(buckets)) {
    total += val;
    if (val > maxVal) {
      maxVal = val;
      maxKey = key;
    }
  }
  return { script: maxKey, count: maxVal, total, buckets };
}

function matchesInlineSource(state, text, languageHint) {
  return state?.text === text && state.languageHint === languageHint;
}

function shouldShowButton(text, targetLang, el, languageHint) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  const detected = el && inlineLanguageDetection.get(el);
  if (matchesInlineSource(detected, text, languageHint) && detected.language) {
    return globalThis.AITranslateLanguage.normalizeLanguage(detected.language)
      !== globalThis.AITranslateLanguage.normalizeLanguage(targetLang);
  }

  const latinTargets = new Set(["en", "fr", "de", "es", "pt", "it", "tr"]);
  if (latinTargets.has(targetLang)) {
    const { script, count, total } = dominantScript(normalized);
    if (total === 0) return false;
    const ratio = count / total;
    if (script !== "latin") return true;
    return ratio < SCRIPT_DOMINANCE_THRESHOLD;
  }

  const mapping = {
    ru: "cyrillic",
    uk: "cyrillic",
    bg: "cyrillic",
    sr: "cyrillic",
    ar: "arabic",
    he: "hebrew",
    el: "greek",
    th: "thai",
    ko: "hangul",
    ja: "jp",
    zh: "cjk"
  };

  const targetScript = mapping[targetLang];
  if (!targetScript) return true;

  const { script, count, total, buckets } = dominantScript(normalized);
  if (total === 0) return false;
  const ratio = count / total;
  if (targetScript === "jp") {
    const japaneseCount = (buckets.hiragana || 0) + (buckets.katakana || 0) + (buckets.cjk || 0);
    const japaneseRatio = japaneseCount / total;
    return japaneseRatio < SCRIPT_DOMINANCE_THRESHOLD;
  }

  if (script !== targetScript) return true;
  return ratio < SCRIPT_DOMINANCE_THRESHOLD;
}

function getInlineContainer(el) {
  if (el.closest("ytd-comment-thread-renderer, ytd-comment-view-model, ytd-comment-renderer")) {
    return el.closest("#content") || el.parentElement;
  }
  return el.parentElement;
}

function skipPreviousInlineControls(node) {
  let next = node.nextElementSibling;
  // Older observers can still expect their own controls immediately after the post.
  while (next?.matches(INLINE_CONTROL_SELECTOR) && !inlineControlOwners.has(next)) {
    node = next;
    next = node.nextElementSibling;
  }
  return node;
}

function placeInlineControls(el, container, { btn, result }) {
  const nodes = btn ? [btn, result] : [result];
  if (isXInlinePage && el.closest(X_ARTICLE_TEXT_SELECTOR) === el) {
    const anchor = skipPreviousInlineControls(el);
    if (anchor.nextElementSibling !== nodes[0] || (btn && skipPreviousInlineControls(btn).nextElementSibling !== result)) {
      anchor.after(...nodes);
    }
  } else if (result.parentElement !== container) {
    nodes.forEach((node) => container.appendChild(node));
  }
}

function getInlineControls(el, container = getInlineContainer(el)) {
  const controls = inlineControls.get(el);
  if (controls?.result.isConnected && controls.result.parentElement === container
      && (!controls.btn || (controls.btn.isConnected && controls.btn.parentElement === container))) {
    return controls;
  }
  return null;
}

function clearInlineControls(el) {
  const controls = inlineControls.get(el);
  inlineControls.delete(el);
  autoTranslationPending.delete(el);
  if (!controls) return;
  inlineControlOwners.delete(controls.btn);
  inlineControlOwners.delete(controls.result);
  controls.btn?.remove();
  controls.result.remove();
}

function isCanonicalInlineTarget(el) {
  if (!el.isConnected || el.closest(INLINE_TRANSLATION_TEXT_SELECTOR) !== el) return false;
  if (!isXInlinePage) return true;
  const legacy = el.closest(X_LEGACY_TEXT_SELECTOR);
  if (legacy) return legacy === el && !el.parentElement?.closest?.(X_LEGACY_TEXT_SELECTOR);
  if (el.querySelector(X_LEGACY_TEXT_SELECTOR)) return false;
  // Use the outermost modern text block unless legacy markup disqualifies it.
  const outer = el.parentElement?.closest(X_ARTICLE_TEXT_SELECTOR);
  return !outer || Boolean(outer.querySelector(X_LEGACY_TEXT_SELECTOR));
}

// Rendered text keeps the source's paragraph breaks (innerText turns <br> and
// block boundaries into newlines). The built-in Translator truncates
// multi-line input, so the translation path splits on those breaks.
function getInlineText(el) {
  try {
    const rendered = typeof el?.innerText === "string" ? el.innerText : "";
    return (rendered || el?.textContent || "").trim();
  } catch (_) {
    return String(el?.textContent || "").trim();
  }
}

// X posts declare their language on the tweet text. Use the nearest such
// annotation, but never the page's own <html>/<body> lang (that is the site UI
// language, not the comment or post language).
function getLanguageHint(el) {
  try {
    const node = el?.closest?.("[lang]");
    if (!node || node === document.documentElement || node === document.body) return "";
    return node.getAttribute("lang") || "";
  } catch (_) {
    return "";
  }
}

function isXInlineTarget(el) {
  return isXInlinePage && Boolean(el.closest(X_POST_TEXT_SELECTOR));
}

function isYoutubeInlineTarget(el) {
  return Boolean(el.closest("ytd-comment-thread-renderer, ytd-comment-view-model, ytd-comment-renderer"));
}

function isInlineTranslationEnabledForElement(el) {
  if (isXInlineTarget(el) && currentConfig.enableXInlineTranslation === false) {
    return false;
  }
  if (isYoutubeInlineTarget(el) && currentConfig.enableYoutubeInlineTranslation === false) {
    return false;
  }
  return true;
}

function isInlineTranslationEnabledForHost() {
  if (isXInlinePage) {
    return currentConfig.enableXInlineTranslation !== false
      || currentConfig.enableXAutoTranslation === true;
  }
  if (isYoutubeInlinePage) {
    return currentConfig.enableYoutubeInlineTranslation !== false
      || currentConfig.enableYoutubeAutoTranslation === true;
  }
  return false;
}

function isAutoTranslationEnabledForElement(el) {
  if (isXInlineTarget(el)) {
    return currentConfig.enableXAutoTranslation === true;
  }
  if (isYoutubeInlineTarget(el)) {
    return currentConfig.enableYoutubeAutoTranslation === true;
  }
  return false;
}

function isAutoTranslationEnabledForHost() {
  if (isXInlinePage) {
    return currentConfig.enableXAutoTranslation === true;
  }
  if (isYoutubeInlinePage) {
    return currentConfig.enableYoutubeAutoTranslation === true;
  }
  return false;
}

function getAutoTranslationSignature(el, controls) {
  const text = getInlineText(el);
  const languageHint = getLanguageHint(el);
  if (!matchesInlineSource(controls, text, languageHint)
      || !shouldShowButton(text, currentConfig.targetLang, el, languageHint)) {
    return "";
  }
  return JSON.stringify([
    text,
    languageHint,
    currentConfig.sourceLang || "auto",
    currentConfig.targetLang || "en",
    currentConfig.provider || "",
    currentConfig.apiUrl || "",
    currentConfig.model || ""
  ]);
}

function ensureAutoTranslationObserver() {
  if (autoTranslationObserver || typeof window.IntersectionObserver !== "function") {
    return;
  }
  autoTranslationObserver = new window.IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      const el = entry.target;
      if (!entry.isIntersecting) {
        autoTranslationVisibleTargets.delete(el);
        return;
      }
      if (!isAutoTranslationEnabledForElement(el) || !isCanonicalInlineTarget(el)) {
        return;
      }
      autoTranslationVisibleTargets.add(el);
      enqueueAutoTranslation(el);
    });
  }, { threshold: 0.1 });
}

function observeAutoTranslationTarget(el, shouldObserve) {
  if (!shouldObserve) {
    autoTranslationObserver?.unobserve(el);
    autoTranslationVisibleTargets.delete(el);
    return;
  }
  ensureAutoTranslationObserver();
  autoTranslationObserver?.observe(el);
}

function stopAutoTranslationObserver() {
  autoTranslationGeneration += 1;
  autoTranslationQueue.length = 0;
  autoTranslationVisibleTargets = new WeakSet();
  if (autoTranslationObserver) {
    autoTranslationObserver.disconnect();
    autoTranslationObserver = null;
  }
}

function finalizeAutoTranslation(task, controls, success) {
  const { el, signature, generation } = task;
  if (autoTranslationPending.get(el) === task) {
    autoTranslationPending.delete(el);
  }
  if (success && generation === autoTranslationGeneration && getInlineControls(el) === controls) {
    controls.completedSignature = signature;
  }
  autoTranslationActive = Math.max(0, autoTranslationActive - 1);
  pumpAutoTranslationQueue();
}

function enqueueAutoTranslation(el) {
  if (!isExtensionContextValid() || !isAutoTranslationEnabledForElement(el) || !isCanonicalInlineTarget(el)) return;
  const controls = getInlineControls(el);
  if (!controls) return;
  const signature = getAutoTranslationSignature(el, controls);
  if (!signature || controls.completedSignature === signature) return;
  const generation = autoTranslationGeneration;
  const pending = autoTranslationPending.get(el);
  if (pending?.signature === signature && pending.generation === generation) return;
  const task = { el, signature, generation };
  autoTranslationPending.set(el, task);
  autoTranslationQueue.push(task);
  pumpAutoTranslationQueue();
}

function pumpAutoTranslationQueue() {
  while (autoTranslationActive < AUTO_TRANSLATION_MAX_CONCURRENT && autoTranslationQueue.length) {
    const task = autoTranslationQueue.shift();
    if (autoTranslationPending.get(task.el) !== task) continue;
    if (
      task.generation !== autoTranslationGeneration
      || !autoTranslationVisibleTargets.has(task.el)
      || !isAutoTranslationEnabledForElement(task.el)
      || !isCanonicalInlineTarget(task.el)
    ) {
      autoTranslationPending.delete(task.el);
      continue;
    }

    const controls = getInlineControls(task.el);
    if (!controls || getAutoTranslationSignature(task.el, controls) !== task.signature) {
      autoTranslationPending.delete(task.el);
      continue;
    }
    const strings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
    autoTranslationActive += 1;
    const started = startInlineTranslation(task.el, controls.btn, controls.result, strings, {
      auto: true,
      signature: task.signature,
      generation: task.generation,
      onComplete: (success) => finalizeAutoTranslation(task, controls, success)
    });
    if (!started) {
      autoTranslationActive = Math.max(0, autoTranslationActive - 1);
      autoTranslationPending.delete(task.el);
    }
  }
}

function startInlineTranslation(el, btn, result, strings, options = {}) {
  const textToTranslate = getInlineText(el);
  if (!textToTranslate || btn?.classList.contains(TRANSLATE_LOADING_CLASS)) {
    return false;
  }

  if (btn) {
    btn.classList.add(TRANSLATE_LOADING_CLASS);
    btn.textContent = strings.buttonLoading;
  }
  result.style.display = "none";
  result.textContent = "";

  const requestId = `inline-${Date.now()}-${streamSeq++}`;
  inlineStreams.set(requestId, {
    result,
    btn,
    strings,
    timeoutId: null,
    onComplete: options.onComplete || null
  });
  armInlineStreamTimeout(requestId);
  const request = {
    action: "translateStream",
    requestId,
    target: "inline",
    text: textToTranslate,
    sourceLang: currentConfig.sourceLang || "auto",
    targetLang: currentConfig.targetLang || "en",
    ...(currentConfig.provider === "chrome" ? { languageHint: getLanguageHint(el) } : {})
  };
  if (options.manual && currentConfig.provider === "chrome") {
    startManualLocalTranslation(request, () => inlineStreams.has(requestId), strings, options.preparation, request.languageHint);
    return true;
  }
  const sent = sendMessageSafe(request, (err) => {
    if (!err) return;
    const entry = inlineStreams.get(requestId);
    if (!entry) return;
    const { result: currentResult, btn: currentBtn, strings: currentStrings } = entry;
    if (currentBtn) {
      currentBtn.classList.remove(TRANSLATE_LOADING_CLASS);
      currentBtn.textContent = currentStrings.buttonIdle;
    }
    currentResult.textContent = formatActionableError(currentStrings, err);
    currentResult.style.display = "block";
    clearInlineStreamState(requestId);
  });
  if (!sent) {
    const entry = inlineStreams.get(requestId);
    if (!entry) return true;
    if (btn) {
      btn.classList.remove(TRANSLATE_LOADING_CLASS);
      btn.textContent = strings.buttonIdle;
    }
    result.textContent = formatActionableError(strings, new Error("Extension context unavailable"));
    result.style.display = "block";
    clearInlineStreamState(requestId);
  }
  return true;
}

function enhanceInlineText(el, force = false) {
  if (!isExtensionContextValid()) return;
  const container = getInlineContainer(el);
  if (!container) {
    return;
  }

  const buttonEnabled = isInlineTranslationEnabledForElement(el);
  const autoEnabled = isAutoTranslationEnabledForElement(el);
  if (!buttonEnabled && !autoEnabled) {
    clearInlineControls(el);
    observeAutoTranslationTarget(el, false);
    return;
  }

  const text = getInlineText(el);
  const languageHint = getLanguageHint(el);
  const existing = getInlineControls(el, container);
  if (!force && matchesInlineSource(existing, text, languageHint)) {
    placeInlineControls(el, container, existing);
    return;
  }

  // Wait for local language detection before creating controls or enqueuing
  // automatic translation. In particular, Latin/Cyrillic text may be foreign
  // even when it uses the same script as the target language.
  if (text && globalThis.AITranslateLanguage && chrome.i18n?.detectLanguage) {
    const detection = inlineLanguageDetection.get(el);
    if (!matchesInlineSource(detection, text, languageHint)) {
      const pending = { text, languageHint, language: null, pending: true };
      inlineLanguageDetection.set(el, pending);
      clearInlineControls(el);
      observeAutoTranslationTarget(el, false);
      globalThis.AITranslateLanguage.detectReliableLanguage(text, languageHint).then((language) => {
        if (inlineLanguageDetection.get(el) !== pending) return;
        pending.language = language;
        pending.pending = false;
        if (isCanonicalInlineTarget(el)) enhanceInlineText(el);
      });
      return;
    }
    if (detection.pending) return;
  }

  const shouldTranslate = shouldShowButton(text, currentConfig.targetLang, el, languageHint);
  const showButton = buttonEnabled && shouldTranslate;
  const shouldAutoTranslate = autoEnabled && shouldTranslate;
  observeAutoTranslationTarget(el, shouldAutoTranslate);

  clearInlineControls(el);
  if (!showButton && !shouldAutoTranslate) {
    return;
  }

  const btn = showButton ? createTranslateButton() : null;
  const result = createResultContainer();
  const controls = { text, languageHint, btn, result };
  const strings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
  if (btn) {
    btn.textContent = strings.buttonIdle;
    const preparation = currentConfig.provider === "chrome"
      ? globalThis.AITranslateLanguage?.createManualTranslationPreparation() : null;
    if (preparation) {
      const entry = preparation.prepare(text, currentConfig.sourceLang || "auto", currentConfig.targetLang || "en", languageHint);
      // Keep the first click from landing before the pair is prepared, so
      // Translator.create() runs inside the click's own activation.
      btn.disabled = true;
      const ready = () => { btn.disabled = false; };
      entry.pending.then(ready, ready);
    }
    btn.addEventListener("click", () => {
      if (btn.disabled || !isCanonicalInlineTarget(el) || getInlineControls(el) !== controls
          || !matchesInlineSource(controls, getInlineText(el), getLanguageHint(el))) return;
      startInlineTranslation(el, btn, result, strings, { manual: true, preparation, languageHint });
    });
  }
  for (const node of btn ? [btn, result] : [result]) {
    node.setAttribute(INLINE_CURRENT_CONTROL_ATTRIBUTE, "");
    inlineControlOwners.set(node, el);
  }
  inlineControls.set(el, controls);
  placeInlineControls(el, container, controls);
  if (shouldAutoTranslate && autoTranslationVisibleTargets.has(el)) {
    enqueueAutoTranslation(el);
  }
}

function scanInlineTargets(targets, force = false) {
  const canonical = [];
  targets.forEach((el) => {
    if (isCanonicalInlineTarget(el)) {
      canonical.push(el);
    } else {
      clearInlineControls(el);
      observeAutoTranslationTarget(el, false);
    }
  });
  canonical.forEach((el) => enhanceInlineText(el, force));
}

function scanForInlineTexts(force = false) {
  scanInlineTargets(document.querySelectorAll(INLINE_TRANSLATION_TEXT_SELECTOR), force);
}

function addInlineTarget(targets, node) {
  if (!node) return;
  if (node.nodeType === 3) {
    addInlineTarget(targets, node.parentElement);
    return;
  }
  if (node.nodeType !== 1) return;
  if (inlineControls.has(node)) targets.add(node);
  const closest = node.closest(INLINE_TRANSLATION_TEXT_SELECTOR);
  if (!closest) return;
  if (!isXInlinePage) {
    targets.add(closest);
    return;
  }
  // A mutation can change the canonical target for the whole overlapping group.
  let root = closest;
  for (let ancestor = root.parentElement?.closest(X_POST_TEXT_SELECTOR); ancestor;
       ancestor = root.parentElement?.closest(X_POST_TEXT_SELECTOR)) {
    root = ancestor;
  }
  targets.add(root);
  root.querySelectorAll(X_POST_TEXT_SELECTOR).forEach((el) => targets.add(el));
}

function collectInlineTargets(targets, node) {
  addInlineTarget(targets, node);
  if (!node || node.nodeType !== 1) return;
  node.querySelectorAll(INLINE_TRANSLATION_TEXT_SELECTOR).forEach((el) => targets.add(el));
}

function collectRemovedInlineTargets(targets, node) {
  if (node.nodeType !== 1) return;
  // The old source may no longer match a selector that requires a live ancestor.
  const addTrackedSource = (candidate) => {
    const source = inlineControlOwners.get(candidate) || candidate;
    if (inlineControls.has(source)) targets.add(source);
  };
  addTrackedSource(node);
  node.querySelectorAll(DETACHED_INLINE_TEXT_SELECTOR).forEach(addTrackedSource);
}

function flushInlineTargetScan() {
  inlineScanScheduled = false;
  const targets = pendingInlineTargets;
  pendingInlineTargets = new Set();
  scanInlineTargets(targets);
}

function scheduleInlineTargetScan(targets) {
  targets.forEach((el) => pendingInlineTargets.add(el));
  if (inlineScanScheduled) return;
  inlineScanScheduled = true;
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(flushInlineTargetScan);
  } else {
    setTimeout(flushInlineTargetScan, 50);
  }
}

function handleInlineMutations(mutations) {
  if (!isExtensionContextValid()) {
    stopInlineObserver();
    return;
  }
  if (!isInlineTranslationEnabledForHost()) return;
  const targets = new Set();
  mutations.forEach((mutation) => {
    if (mutation.type === "attributes" && mutation.attributeName === "class"
        && !inlineControls.has(mutation.target) && !mutation.target.matches(X_ARTICLE_TEXT_CANDIDATE)) {
      return;
    }
    // An ancestor can change which nested post is canonical or what language it inherits.
    if (mutation.type === "attributes"
        && mutation.target !== document.documentElement && mutation.target !== document.body) {
      collectInlineTargets(targets, mutation.target);
    } else {
      addInlineTarget(targets, mutation.target);
    }
    if (mutation.type === "childList") {
      if (isXInlinePage) {
        const previous = mutation.previousSibling;
        const adjacent = previous?.nodeType === 1 ? previous : previous?.previousElementSibling;
        const owner = inlineControlOwners.get(adjacent);
        if (owner) targets.add(owner);
        else addInlineTarget(targets, adjacent);
      }
      mutation.addedNodes.forEach((node) => collectInlineTargets(targets, node));
      mutation.removedNodes.forEach((node) => collectRemovedInlineTargets(targets, node));
    }
  });
  if (!targets.size) return;
  scheduleInlineTargetScan(targets);
}

function stopInlineObserver() {
  if (inlineObserver) {
    inlineObserver.disconnect();
    inlineObserver = null;
  }
  pendingInlineTargets.clear();
  inlineScanScheduled = false;
  stopAutoTranslationObserver();
}

function updateInlineObserver(forceFullScan = false) {
  if (!shouldRunInlineTranslation) return;

  if (!isInlineTranslationEnabledForHost()) {
    stopInlineObserver();
    scanForInlineTexts();
    return;
  }

  if (!inlineObserver) {
    inlineObserver = new MutationObserver(handleInlineMutations);
    inlineObserver.observe(document.documentElement, {
      childList: true,
      characterData: true,
      subtree: true,
      ...(isXInlinePage ? { attributeFilter: ["lang", "dir", "data-testid", "class"] } : {})
    });
    forceFullScan = true;
  }

  if (forceFullScan || !isAutoTranslationEnabledForHost()) {
    stopAutoTranslationObserver();
  }

  if (forceFullScan) {
    scanForInlineTexts(true);
  }
}

function ensureOverlay() {
  if (overlayEl && overlayContentEl) return;
  overlayEl = document.getElementById("ai-translate-overlay");
  if (!overlayEl) {
    overlayEl = document.createElement("div");
    overlayEl.id = "ai-translate-overlay";
    document.body.appendChild(overlayEl);
  }
  overlayEl.className = "ai-translate-overlay";
  overlayEl.innerHTML = "";

  overlayContentEl = document.createElement("div");
  overlayContentEl.className = "ai-translate-overlay-content";
  overlayEl.appendChild(overlayContentEl);

  overlayActionsEl = document.createElement("div");
  overlayActionsEl.className = "ai-translate-overlay-actions";

  const strings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = strings.copy;
  copyBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(overlayContentEl.textContent || "").catch(() => {});
  });

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = strings.close;
  closeBtn.addEventListener("click", () => {
    overlayEl.classList.remove("visible");
  });

  overlayActionsEl.appendChild(copyBtn);
  overlayActionsEl.appendChild(closeBtn);
}

function applyOverlayMode(mode) {
  ensureOverlay();
  const resolvedMode = mode === "center" ? "center" : "toast";
  if (resolvedMode === "center") {
    overlayEl.classList.add("centered");
    if (!overlayActionsEl?.parentElement) {
      overlayEl.appendChild(overlayActionsEl);
    }
  } else {
    overlayEl.classList.remove("centered");
    if (overlayActionsEl?.parentElement === overlayEl) {
      overlayEl.removeChild(overlayActionsEl);
    }
  }
}

function stopOverlayLoadingAnimation() {
  if (overlayLoadingTimer) {
    clearInterval(overlayLoadingTimer);
    overlayLoadingTimer = null;
  }
  overlayLoadingRequestId = null;
  overlayLoadingFrame = 0;
}

function startOverlayLoadingAnimation(requestId) {
  stopOverlayLoadingAnimation();
  if (overlayTimer) {
    clearTimeout(overlayTimer);
    overlayTimer = null;
  }
  overlayLoadingRequestId = requestId || null;
  overlayLoadingFrame = 0;
  const frames = [".", "..", "...", ".."];
  ensureOverlay();
  overlayEl.className = "ai-translate-overlay";
  applyOverlayMode(currentConfig.overlayMode || "toast");
  overlayEl.classList.add("visible");
  overlayContentEl.textContent = frames[0];
  overlayLoadingTimer = setInterval(() => {
    overlayLoadingFrame = (overlayLoadingFrame + 1) % frames.length;
    if (!overlayContentEl) return;
    overlayContentEl.textContent = frames[overlayLoadingFrame];
  }, 350);
}

function showGlobalOverlay(text, finalize) {
  const mode = currentConfig.overlayMode || "toast";
  const durationSeconds =
    typeof currentConfig.overlayDuration === "number" && currentConfig.overlayDuration > 0
      ? currentConfig.overlayDuration
      : 6;
  ensureOverlay();
  stopOverlayLoadingAnimation();
  overlayEl.className = "ai-translate-overlay";
  overlayContentEl.textContent = text;
  applyOverlayMode(mode);
  overlayEl.classList.add("visible");
  if (overlayTimer) {
    clearTimeout(overlayTimer);
    overlayTimer = null;
  }
  if (finalize) {
    overlayTimer = setTimeout(() => {
      overlayEl.classList.remove("visible");
    }, durationSeconds * 1000);
  }
}

function applyStreamUpdate({ requestId, target, text, done, error }) {
  if (target === "overlay") {
    if (requestId && text === "Translating..." && !done) {
      startOverlayLoadingAnimation(requestId);
      return;
    }
    if (requestId && overlayLoadingRequestId && requestId === overlayLoadingRequestId) {
      stopOverlayLoadingAnimation();
    }
    showGlobalOverlay(text, Boolean(done));
    if (requestId && requestId === activeSelectionRequestId) {
      if (done) {
        clearSelectionStreamState();
      } else {
        const strings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
        armSelectionTimeout(requestId, strings);
      }
    }
    return;
  }
  if (target === "inline" && requestId) {
    const entry = inlineStreams.get(requestId);
    if (!entry) return;
    const { result, btn, strings } = entry;
    armInlineStreamTimeout(requestId);
    result.textContent = text || "";
    result.style.display = "block";
    if (done) {
      if (btn) {
        btn.classList.remove(TRANSLATE_LOADING_CLASS);
        btn.textContent = error ? strings.buttonIdle : strings.buttonDone;
      }
      if (error) {
        result.textContent = `${strings.errorPrefix}: ${text}`;
      }
      clearInlineStreamState(requestId, !error);
    }
  }
}

function refreshContentConfig(endpointChanged = false) {
  endpointRefreshPending ||= endpointChanged;
  const generation = ++configRequestGeneration;
  sendMessageSafe({ action: "getContentConfig" }, (err, response) => {
    if (err || !response?.ok || generation !== configRequestGeneration) return;
    const previous = currentConfig;
    currentConfig = { ...DEFAULT_CONFIG, ...response.config };
    if (!currentConfig.selectionShortcut) {
      hideSelectionButton();
    } else if (selectionButton) {
      const strings = getLocaleStrings(currentConfig.uiLang || currentConfig.targetLang);
      selectionButton.title = strings.selectionTitle;
      if (selectionButton.style.display !== "none") prepareSelectionTranslation();
    }
    const inlineSettingsChanged = [
      "targetLang", "uiLang", "enableXInlineTranslation", "enableYoutubeInlineTranslation",
      "enableXAutoTranslation", "enableYoutubeAutoTranslation", "sourceLang",
      "provider", "model", "deepseekThinkingEnabled"
    ].some((key) => previous[key] !== currentConfig[key]);
    const forceInlineRefresh = !contentConfigLoaded || endpointRefreshPending;
    if (shouldRunInlineTranslation && !contentConfigLoaded) {
      // Retire earlier controls without removing nodes their observers still own.
      for (const node of document.querySelectorAll(INLINE_CONTROL_SELECTOR)) {
        node.removeAttribute(INLINE_CURRENT_CONTROL_ATTRIBUTE);
      }
      document.documentElement.setAttribute("data-ai-translate-inline-managed", "");
    }
    contentConfigLoaded = true;
    endpointRefreshPending = false;
    if (shouldRunInlineTranslation && (forceInlineRefresh || inlineSettingsChanged)) {
      updateInlineObserver(true);
    }
  });
}

if (isExtensionContextValid()) {
  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.action === "translateLocally" && _sender.id === chrome.runtime.id) {
        if (typeof message.text !== "string" || !message.text.trim() || !globalThis.AITranslateLanguage) {
          sendResponse({ ok: false, error: "Local translation is unavailable." });
          return;
        }
        globalThis.AITranslateLanguage.translateLocally(message.text, message.sourceLang, message.targetLang, undefined, message.languageHint)
          .then((text) => sendResponse({ ok: true, text }))
          .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
        return true;
      }
      if (message?.action === "contentConfigChanged") {
        refreshContentConfig(message.endpointChanged === true);
        return;
      }
      if (message?.action === "aiTranslatePing") {
        if (typeof sendResponse === "function") {
          sendResponse({ ok: true });
        }
        return;
      }
      if (message?.action === "showTranslation" && message.text) {
        showGlobalOverlay(message.text, true);
      }
      if (message?.action === "streamUpdate") {
        applyStreamUpdate(message);
      }
    });

    refreshContentConfig();
  } catch (err) {
    // Ignore when extension context is invalidated.
  }
}

function handleSelectionUpdate() {
  if (selectionTimer) {
    clearTimeout(selectionTimer);
  }
  selectionTimer = setTimeout(() => {
    if (isMouseSelecting) {
      hideSelectionButton();
      return;
    }
    if (!currentConfig.selectionShortcut) {
      hideSelectionButton();
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      hideSelectionButton();
      return;
    }
    const text = selection.toString();
    if (!text.trim()) {
      hideSelectionButton();
      return;
    }
    const range = selection.getRangeAt(0);
    const rects = range.getClientRects();
    const rect = (rects.length ? rects[rects.length - 1] : null) || range.getBoundingClientRect();
    if (!rect || rect.width === 0) {
      hideSelectionButton();
      return;
    }
    lastSelectionText = text;
    prepareSelectionTranslation();
    positionSelectionButton(rect);
  }, 80);
}

document.addEventListener("mousedown", (event) => {
  if (event.button !== 0) return;
  const target = event.target;
  if (target && (target.closest?.(".ai-translate-selection-btn") || target.closest?.(".ai-translate-overlay"))) {
    return;
  }
  isMouseSelecting = true;
  hideSelectionButton();
});

document.addEventListener("mouseup", (event) => {
  if (event.button !== 0) return;
  isMouseSelecting = false;
  handleSelectionUpdate();
});
document.addEventListener("keyup", handleSelectionUpdate);
document.addEventListener("selectionchange", handleSelectionUpdate);

window.addEventListener("scroll", () => {
  if (!selectionButton || selectionButton.style.display === "none") return;
  hideSelectionButton();
});
} catch (err) {
  const message = String(err?.message || err || "");
  if (!message.includes("Extension context invalidated")) {
    throw err;
  }
}
})();
