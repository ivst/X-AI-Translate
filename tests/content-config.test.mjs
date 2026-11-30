import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../content.js", import.meta.url), "utf8");
const languageSource = await readFile(new URL("../language-tools.js", import.meta.url), "utf8");
const legacyPostSelector = '[data-testid="tweetText"]';
const postTextAttributesSelector = "div[lang][dir]";
const articlePostCandidate = `article ${postTextAttributesSelector}`;
const currentPostSelector = `${articlePostCandidate}.whitespace-pre-wrap`;
const youtubeCommentSelector = "ytd-comment-view-model #content-text";
const inlineButtonSelector = 'button.ai-translate-btn[data-ai-translate="button"]';
const inlineResultSelector = 'div.ai-translate-result[data-ai-translate="result"]';
const currentControlAttribute = "data-ai-translate-inline-current";
const includesSelector = (list, selector) => list.split(", ").includes(selector);

test("content scripts use the settings message channel and ignore stale responses", () => {
  const requests = [];
  let onMessage;
  let activeObservers = 0;
  let scans = 0;
  const chrome = {
    runtime: {
      id: "extension",
      lastError: null,
      onMessage: { addListener(listener) { onMessage = listener; } },
      sendMessage(message, callback) { requests.push({ message, callback }); }
    },
    get storage() { throw new Error("Content scripts must not access extension storage"); }
  };
  const context = vm.createContext({
    chrome,
    window: { location: { hostname: "x.com" }, addEventListener() {} },
    document: {
      documentElement: { setAttribute() {} },
      addEventListener() {},
      querySelectorAll(selector) {
        if (!includesSelector(selector, inlineButtonSelector)) scans++;
        return [];
      }
    },
    MutationObserver: class {
      observe() { activeObservers++; }
      disconnect() { activeObservers--; }
    },
    setTimeout, clearTimeout
  });
  vm.runInContext(source, context);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].message.action, "getContentConfig");
  onMessage({ action: "contentConfigChanged" });
  assert.equal(requests.length, 2);
  requests[1].callback({
    ok: true, config: { enableXInlineTranslation: false, enableXAutoTranslation: false }
  });
  requests[0].callback({
    ok: true, config: { enableXInlineTranslation: true }
  });
  assert.equal(activeObservers, 0, "stale response must not enable X inline translation");
  onMessage({ action: "contentConfigChanged" });
  requests[2].callback({
    ok: true, config: { enableXInlineTranslation: true }
  });
  assert.equal(activeObservers, 1, "updated settings are applied without reloading the page");
  const previousScans = scans;
  onMessage({ action: "contentConfigChanged" });
  requests[3].callback({
    ok: true, config: { enableXInlineTranslation: true, overlayDuration: 10 }
  });
  assert.equal(scans, previousScans, "unrelated settings do not reset inline translations");
});

test("completed auto-translations are requested again after inline settings rebuild result nodes", () => {
  const requests = [];
  let onMessage;
  let intersection;
  const children = [];
  const container = {
    appendChild(node) { children.push(node); node.parentElement = this; },
    querySelectorAll(selector) {
      return children.filter((node) => selector === "[data-ai-translate]"
        ? node.dataset.aiTranslate : `.${node.className}` === selector);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  const tweet = {
    textContent: "こんにちは世界", isConnected: true, parentElement: container,
    closest(selector) { return includesSelector(selector, legacyPostSelector) ? this : null; }
  };
  function createElement() {
    const classes = new Set();
    const node = {
      style: {}, dataset: {}, isConnected: true, classList: {
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      addEventListener() {},
      setAttribute() {},
      remove() { children.splice(children.indexOf(node), 1); }
    };
    return node;
  }
  const context = vm.createContext({
    chrome: { runtime: {
      id: "extension", lastError: null,
      onMessage: { addListener(listener) { onMessage = listener; } },
      sendMessage(message, callback) { requests.push({ message, callback }); }
    } },
    window: {
      location: { hostname: "x.com" }, addEventListener() {},
      IntersectionObserver: class {
        constructor(callback) { intersection = callback; }
        observe() {} unobserve() {} disconnect() {}
      }
    },
    document: {
      documentElement: { setAttribute() {} }, addEventListener() {}, createElement,
      querySelectorAll(selector) { return includesSelector(selector, legacyPostSelector) ? [tweet] : []; }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout() { return 1; }, clearTimeout() {}
  });
  vm.runInContext(source, context);
  const config = { enableXAutoTranslation: true, enableXInlineTranslation: true, targetLang: "en", uiLang: "en" };
  const applyConfig = (next, notify = true) => {
    if (notify) onMessage({ action: "contentConfigChanged" });
    requests.at(-1).callback({ ok: true, config: next });
  };
  const translate = () => {
    intersection([{ target: tweet, isIntersecting: true }]);
    return requests.filter((req) => req.message.action === "translateStream");
  };
  const finish = (request, text) => onMessage({ action: "streamUpdate", target: "inline", requestId: request.message.requestId, text, done: true });
  applyConfig(config, false);
  const first = translate();
  assert.equal(first.length, 1);
  finish(first[0], "Hello world");
  const oldResult = container.querySelector(".ai-translate-result");
  assert.equal(oldResult.textContent, "Hello world");
  assert.equal(translate().length, 1, "completed text is deduplicated without a refresh");

  applyConfig({ ...config, uiLang: "ru" });
  assert.notEqual(container.querySelector(".ai-translate-result"), oldResult);
  const second = translate();
  assert.equal(second.length, 2, "unchanged translation signature must be requested again");
  finish(second[1], "Hello again");
  assert.equal(container.querySelector(".ai-translate-result").textContent, "Hello again");

  applyConfig({ ...config, uiLang: "ru", enableXInlineTranslation: false });
  const third = translate();
  assert.equal(third.length, 3, "toggling buttons must not leave a blank translation");
  finish(third[2], "Hello once more");
  assert.equal(container.querySelector(".ai-translate-result").textContent, "Hello once more");
});

test("same-script foreign language detection controls inline buttons and waits for confidence", async () => {
  const children = [];
  const requests = [];
  let resolveDetection;
  const container = {
    appendChild(node) { children.push(node); node.parentElement = this; },
    querySelectorAll(selector) {
      return children.filter((node) => selector === "[data-ai-translate]"
        ? node.dataset.aiTranslate : `.${node.className}` === selector);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  const tweet = {
    textContent: "Guten Morgen, wie geht es Ihnen?", isConnected: true, parentElement: container,
    closest(selector) { return includesSelector(selector, legacyPostSelector) ? this : null; }
  };
  function createElement() {
    const node = {
      style: {}, dataset: {}, isConnected: true, classList: { add() {}, remove() {}, contains() { return false; } },
      addEventListener() {}, setAttribute() {}, remove() { children.splice(children.indexOf(node), 1); }
    };
    return node;
  }
  const context = vm.createContext({
    chrome: {
      i18n: { detectLanguage: () => new Promise(resolve => { resolveDetection = resolve; }) },
      runtime: {
        id: "extension", lastError: null, onMessage: { addListener() {} },
        sendMessage(message, callback) { requests.push({ message, callback }); }
      }
    },
    window: { location: { hostname: "x.com" }, addEventListener() {} },
    document: {
      documentElement: { setAttribute() {} }, addEventListener() {}, createElement,
      querySelectorAll(selector) { return includesSelector(selector, legacyPostSelector) ? [tweet] : []; }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout, clearTimeout
  });
  vm.runInContext(languageSource, context);
  vm.runInContext(source, context);
  requests[0].callback({ ok: true, config: { targetLang: "en", enableXInlineTranslation: true } });
  assert.equal(children.length, 0, "no buttons before the detector settles");
  resolveDetection({ isReliable: true, languages: [{ language: "de", percentage: 100 }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(container.querySelector(".ai-translate-btn"), "German text is offered for translation into English");
});

function manualTranslationHarness(config = {}, { strictGesture = false, availability = async () => "downloadable", tweetText = "こんにちは世界", tweetInnerText = tweetText, tweetLang = "ja", detect, postSelector = legacyPostSelector, hostname = "x.com", setup } = {}) {
  const requests = [];
  const timers = new Map();
  const documentEvents = {};
  const activation = { isActive: false };
  const translations = [];
  let timerId = 0;
  let intersection;
  let mutations;
  let mutationOptions;
  const observed = new Set();
  let currentConfig = {
    provider: "chrome", sourceLang: "ja", targetLang: "en", selectionShortcut: true, ...config
  };
  function element() {
    const classes = new Set();
    const attributes = new Map();
    return {
      nodeType: 1, style: {}, dataset: {}, children: [], events: {},
      get isConnected() { return this.parentElement?.isConnected ?? false; },
      get nextElementSibling() {
        const siblings = this.parentElement?.children;
        return siblings?.slice(siblings.indexOf(this) + 1).find(node => node.nodeType === 1) ?? null;
      },
      get previousElementSibling() {
        const siblings = this.parentElement?.children;
        return siblings?.slice(0, siblings.indexOf(this)).findLast(node => node.nodeType === 1) ?? null;
      },
      classList: {
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      addEventListener(name, listener) { this.events[name] = listener; },
      setAttribute(name, value) { attributes.set(name, value); },
      removeAttribute(name) { attributes.delete(name); },
      hasAttribute(name) { return attributes.has(name); },
      appendChild(node) { this.children.push(node); node.parentElement = this; },
      after(...nodes) {
        const parent = this.parentElement;
        nodes.forEach(node => node.remove());
        parent.children.splice(parent.children.indexOf(this) + 1, 0, ...nodes);
        nodes.forEach(node => { node.parentElement = parent; });
      },
      removeChild(node) { this.children.splice(this.children.indexOf(node), 1); node.parentElement = null; },
      remove() { this.parentElement?.removeChild(this); },
      matches(selector) {
        const modern = this.postSelector === currentPostSelector;
        const hasPostAttributes = modern && this.lang && this.dir != null;
        const inArticle = hasPostAttributes && this.parentElement?.closest("article");
        return (!modern && this.postSelector && includesSelector(selector, this.postSelector))
          || (hasPostAttributes && includesSelector(selector, postTextAttributesSelector))
          || (inArticle && (includesSelector(selector, articlePostCandidate)
            || (this.classList.contains("whitespace-pre-wrap") && includesSelector(selector, currentPostSelector))))
          || (includesSelector(selector, "[lang]") && Boolean(this.lang))
          || (includesSelector(selector, "[data-ai-translate]") && Boolean(this.dataset.aiTranslate))
          || (includesSelector(selector, inlineButtonSelector)
            && this.className === "ai-translate-btn" && this.dataset.aiTranslate === "button")
          || (includesSelector(selector, inlineResultSelector)
            && this.className === "ai-translate-result" && this.dataset.aiTranslate === "result")
          || `.${this.className}` === selector;
      },
      closest(selector) {
        return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
      },
      querySelectorAll(selector) {
        return this.children.flatMap(node => [
          ...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)
        ]);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    };
  }
  const container = element();
  const body = element();
  if (hostname === "x.com") body.postSelector = "article";
  Object.defineProperty(body, "isConnected", { value: true });
  body.appendChild(container);
  const post = (selector, text, innerText = text, lang = "ja") => {
    const node = Object.assign(element(), {
      postSelector: selector, textContent: text, innerText, lang, dir: "auto",
      getAttribute(name) { return name === "lang" ? this.lang || null : null; }
    });
    if (selector === currentPostSelector) node.classList.add("whitespace-pre-wrap");
    return node;
  };
  const tweet = post(postSelector, tweetText, tweetInnerText, tweetLang);
  const media = element();
  container.appendChild(tweet);
  if (postSelector === currentPostSelector) container.appendChild(media);
  setup?.({ body, container, tweet, post });
  const context = vm.createContext({
    chrome: { ...(detect ? { i18n: { detectLanguage: detect } } : {}), runtime: {
      id: "extension", lastError: null, onMessage: { addListener(listener) { documentEvents.runtimeMessage = listener; } },
      getURL: path => path,
      sendMessage(message, callback) {
        requests.push(message);
        // Simulate losing the gesture on a cold worker round trip.
        if (message.action === "translateStream") activation.isActive = false;
        if (message.action !== "getContentConfig") callback?.({ ok: true });
        else callback({ ok: true, config: currentConfig });
      }
    } },
    navigator: { userActivation: activation },
    Translator: {
      availability,
      async create(options) {
        assert.equal(activation.isActive, true, "create must retain the click's activation");
        const translation = { options };
        options.monitor({ addEventListener(_event, listener) { translation.progress = listener; } });
        translations.push(translation);
        return {
          translate(text) {
            translation.text = text;
            return new Promise((resolve, reject) => Object.assign(translation, { resolve, reject }));
          },
          destroy() { translation.destroyed = true; }
        };
      }
    },
    window: {
      location: { hostname }, innerWidth: 1000, addEventListener() {},
      getSelection: () => ({
        toString: () => tweet.textContent, rangeCount: 1,
        getRangeAt: () => ({ getClientRects: () => [{ width: 100, right: 200, top: 100 }] })
      }),
      IntersectionObserver: class {
        constructor(callback) { intersection = callback; }
        observe(node) { observed.add(node); }
        unobserve(node) { observed.delete(node); }
        disconnect() { observed.clear(); }
      }
    },
    document: {
      body, documentElement: element(), createElement: element, getElementById: () => null,
      addEventListener(name, callback) { documentEvents[name] = callback; },
      querySelectorAll(selector) { return body.querySelectorAll(selector); }
    },
    MutationObserver: class {
      constructor(callback) { mutations = callback; }
      observe(_root, options) { mutationOptions = options; }
      disconnect() {}
    },
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(languageSource, context);
  vm.runInContext(source, context);
  const click = node => {
    activation.isActive = true;
    node.events.click();
    if (strictGesture) activation.isActive = false;
  };
  const selection = () => {
    documentEvents.selectionchange();
    [...timers.values()].find(timer => timer.delay === 80).callback();
    return body.querySelector(".ai-translate-selection-btn");
  };
  return {
    requests, translations, container, body, tweet, media, click, selection, post, observed,
    receiveLocal: (message) => new Promise(resolve => documentEvents.runtimeMessage(message, { id: "extension" }, resolve)),
    context,
    mutationOptions,
    makeVisible: (target = tweet) => intersection([{ target, isIntersecting: true }]),
    mutate: (...records) => {
      mutations(records);
      const scheduled = [...timers].find(([, timer]) => timer.delay === 50);
      if (scheduled) {
        const [id, timer] = scheduled;
        timers.delete(id);
        timer.callback();
      }
    },
    applyConfig: (patch) => {
      currentConfig = { ...currentConfig, ...patch };
      documentEvents.runtimeMessage({ action: "contentConfigChanged" }, { id: "extension" });
    },
    finish: (request, text) => documentEvents.runtimeMessage({
      action: "streamUpdate", target: "inline", requestId: request.requestId, text, done: true
    }, { id: "extension" }),
    expire: () => [...timers.values()].find(timer => timer.delay === 45000).callback()
  };
}
const settleTranslation = () => new Promise(resolve => setImmediate(resolve));

test("a new content context retires old controls without prompting their observer to restore them", () => {
  let staleButton;
  let staleResult;
  const h = manualTranslationHarness({ provider: "googletranslate" }, {
    postSelector: currentPostSelector,
    setup({ tweet, post }) {
      staleButton = post("", "Текст");
      staleButton.className = "ai-translate-btn";
      staleButton.dataset.aiTranslate = "button";
      staleButton.setAttribute(currentControlAttribute, "");
      staleResult = post("", "Старый перевод");
      staleResult.className = "ai-translate-result";
      staleResult.dataset.aiTranslate = "result";
      staleResult.setAttribute(currentControlAttribute, "");
      tweet.after(staleButton, staleResult);
    }
  });
  assert.equal(h.context.document.documentElement.hasAttribute("data-ai-translate-inline-managed"), true);
  assert.equal(staleButton.hasAttribute(currentControlAttribute), false);
  assert.equal(staleResult.hasAttribute(currentControlAttribute), false);
  const button = staleResult.nextElementSibling;
  const result = button.nextElementSibling;
  assert.equal(button.hasAttribute(currentControlAttribute), true);
  assert.equal(result.hasAttribute(currentControlAttribute), true);
  assert.deepEqual(h.container.children, [h.tweet, staleButton, staleResult, button, result, h.media]);
  h.click(button);
  h.finish(h.requests.find(entry => entry.action === "translateStream"), "Current translation");
  assert.equal(result.textContent, "Current translation");
  assert.equal(staleResult.textContent, "Старый перевод");
});

test("older controls inserted after startup do not cause the current controls to move ahead of them", () => {
  const h = manualTranslationHarness({ provider: "googletranslate" }, { postSelector: currentPostSelector });
  const button = h.tweet.nextElementSibling;
  const result = button.nextElementSibling;
  const oldButton = h.post("", "Текст");
  oldButton.className = "ai-translate-btn";
  oldButton.dataset.aiTranslate = "button";
  const oldResult = h.post("", "Старый перевод");
  oldResult.className = "ai-translate-result";
  oldResult.dataset.aiTranslate = "result";
  h.tweet.after(oldButton, oldResult);
  h.mutate({
    type: "childList", target: h.container, previousSibling: h.tweet,
    addedNodes: [oldButton, oldResult], removedNodes: []
  });
  assert.deepEqual(h.container.children, [h.tweet, oldButton, oldResult, button, result, h.media]);
  assert.equal(oldButton.hasAttribute(currentControlAttribute), false);
  assert.equal(oldResult.hasAttribute(currentControlAttribute), false);
});

test("an invalidated content context no longer adds inline translation controls", () => {
  const h = manualTranslationHarness({ provider: "googletranslate" });
  h.context.chrome.runtime.id = undefined;
  const newPost = h.post(currentPostSelector, "新しい文章");
  const added = h.post("", "");
  added.appendChild(newPost);
  h.body.appendChild(added);
  h.mutate({ type: "childList", target: h.body, addedNodes: [added], removedNodes: [] });
  assert.equal(added.querySelector(".ai-translate-btn"), null);
});

test("X posts without tweetText place manual and automatic translation before media", () => {
  const markup = { postSelector: currentPostSelector };
  const manual = manualTranslationHarness({ provider: "googletranslate" }, markup);
  const button = manual.container.querySelector(".ai-translate-btn");
  assert.ok(button);
  const result = manual.container.querySelector(".ai-translate-result");
  assert.ok(result);
  assert.deepEqual(manual.container.children, [manual.tweet, button, result, manual.media]);
  manual.click(button);
  assert.equal(manual.requests.find(entry => entry.action === "translateStream")?.text, "こんにちは世界");

  const auto = manualTranslationHarness({
    provider: "googletranslate", enableXInlineTranslation: false, enableXAutoTranslation: true
  }, markup);
  assert.equal(auto.container.querySelector(".ai-translate-btn"), null);
  auto.makeVisible();
  const autoResult = auto.container.querySelector(".ai-translate-result");
  assert.ok(autoResult);
  assert.deepEqual(auto.container.children, [auto.tweet, autoResult, auto.media]);
  assert.equal(auto.requests.find(entry => entry.action === "translateStream")?.text, "こんにちは世界");
});

test("X recognizes single-line posts with an explicit text direction", () => {
  for (const [dir, text, lang] of [
    ["ltr", "こんにちは世界", "ja"],
    ["rtl", "مرحبًا بالعالم", "ar"]
  ]) {
    const h = manualTranslationHarness({ provider: "googletranslate" }, {
      postSelector: currentPostSelector, tweetText: text, tweetLang: lang,
      setup({ tweet }) { tweet.dir = dir; }
    });
    const button = h.container.querySelector(".ai-translate-btn");
    assert.ok(button, `expected a button for dir=${dir}`);
    h.click(button);
    assert.equal(h.requests.find(entry => entry.action === "translateStream")?.text, text);
  }
});

test("YouTube uses the comment content container for manual and automatic translation", () => {
  const h = manualTranslationHarness({ provider: "googletranslate", enableYoutubeAutoTranslation: true }, {
    hostname: "www.youtube.com", postSelector: youtubeCommentSelector,
    setup({ body, container, tweet, post }) {
      body.postSelector = "ytd-comment-view-model";
      container.postSelector = "#content";
      const wrapper = post("", "");
      tweet.remove();
      wrapper.appendChild(tweet);
      container.appendChild(wrapper);
    }
  });
  const button = h.container.querySelector(".ai-translate-btn");
  const result = h.container.querySelector(".ai-translate-result");
  assert.ok(button && result);
  assert.equal(button.parentElement, h.container);
  assert.equal(result.parentElement, h.container);
  const requests = () => h.requests.filter(entry => entry.action === "translateStream");
  h.click(button);
  assert.equal(requests()[0]?.text, h.tweet.innerText);
  h.finish(requests()[0], "Manual translation");
  assert.equal(result.textContent, "Manual translation");

  h.applyConfig({ enableYoutubeInlineTranslation: false });
  assert.equal(button.isConnected, false);
  const autoResult = h.container.querySelector(".ai-translate-result");
  assert.equal(autoResult.parentElement, h.container);
  h.makeVisible();
  assert.equal(requests()[1]?.text, h.tweet.innerText);
  h.finish(requests()[1], "Automatic translation");
  assert.equal(autoResult.textContent, "Automatic translation");
});

test("X scans prefer the legacy text when either layout wraps the other", () => {
  const config = { provider: "googletranslate", enableXAutoTranslation: true };
  const nested = manualTranslationHarness(config, {
    setup({ tweet, post }) { tweet.appendChild(post(currentPostSelector, "内側の文章")); }
  });
  assert.deepEqual([...nested.observed], [nested.tweet]);
  assert.equal(nested.container.querySelectorAll(".ai-translate-btn").length, 1);
  assert.equal(nested.tweet.querySelector(".ai-translate-btn"), null);

  const initial = manualTranslationHarness(config, { postSelector: currentPostSelector });
  const oldButton = initial.container.querySelector(".ai-translate-btn");
  const legacy = initial.post(legacyPostSelector, "移された文章");
  initial.tweet.appendChild(legacy);
  initial.mutate({ type: "childList", target: initial.tweet, addedNodes: [legacy], removedNodes: [] });
  assert.equal(oldButton.isConnected, false);
  assert.deepEqual([...initial.observed], [legacy]);
  assert.equal(initial.container.querySelectorAll(".ai-translate-btn").length, 1);
  initial.click(initial.tweet.querySelector(".ai-translate-btn"));
  assert.equal(initial.requests.find(entry => entry.action === "translateStream")?.text, "移された文章");

  legacy.remove();
  initial.mutate({ type: "childList", target: initial.tweet, addedNodes: [], removedNodes: [legacy] });
  assert.deepEqual([...initial.observed], [initial.tweet]);
  assert.ok(initial.container.querySelector(".ai-translate-btn"));
  assert.equal(initial.tweet.querySelector(".ai-translate-btn"), null);
});

test("X recognizes and clears a post when its text class changes in place", () => {
  const h = manualTranslationHarness({ provider: "googletranslate", enableXAutoTranslation: true }, {
    postSelector: currentPostSelector,
    setup({ tweet }) { tweet.classList.remove("whitespace-pre-wrap"); }
  });
  assert.ok(h.mutationOptions.attributeFilter.includes("class"));
  assert.equal(h.container.querySelector(".ai-translate-btn"), null);
  const mutation = { type: "attributes", attributeName: "class", target: h.tweet };

  h.tweet.classList.add("whitespace-pre-wrap");
  h.mutate(mutation);
  const button = h.container.querySelector(".ai-translate-btn");
  assert.ok(button);
  assert.ok(h.observed.has(h.tweet));

  h.tweet.classList.remove("whitespace-pre-wrap");
  h.mutate(mutation);
  assert.equal(button.isConnected, false);
  assert.equal(h.container.querySelector(".ai-translate-result"), null);
  assert.equal(h.observed.has(h.tweet), false);
});

test("X recanonicalizes nested posts when an existing wrapper gains or loses tweetText", () => {
  let fallback;
  const h = manualTranslationHarness({ provider: "googletranslate", enableXAutoTranslation: true }, {
    setup({ tweet, post }) {
      fallback = post(currentPostSelector, "内側の文章");
      tweet.appendChild(fallback);
    }
  });
  const mutation = { type: "attributes", attributeName: "data-testid", target: h.tweet };
  const legacyButton = h.container.querySelector(".ai-translate-btn");
  assert.ok(legacyButton);
  h.tweet.postSelector = "";
  h.mutate(mutation);
  assert.deepEqual([...h.observed], [fallback]);
  assert.equal(legacyButton.isConnected, false);
  const fallbackButton = h.tweet.querySelector(".ai-translate-btn");
  assert.ok(fallbackButton);
  h.click(fallbackButton);
  assert.equal(h.requests.find(entry => entry.action === "translateStream")?.text, "内側の文章");

  h.tweet.postSelector = legacyPostSelector;
  h.mutate(mutation);
  assert.deepEqual([...h.observed], [h.tweet]);
  assert.equal(fallbackButton.isConnected, false);
  assert.equal(h.tweet.querySelector(".ai-translate-btn"), null);
  assert.equal(h.container.querySelectorAll(".ai-translate-btn").length, 1);
});

test("nested modern X text contributes to one request without extension UI", () => {
  let inner;
  const h = manualTranslationHarness({ provider: "googletranslate", enableXAutoTranslation: true }, {
    postSelector: currentPostSelector,
    setup({ tweet, post }) {
      const outerText = tweet.innerText;
      inner = post(currentPostSelector, "内側の文章");
      tweet.appendChild(inner);
      Object.defineProperty(tweet, "innerText", {
        get() { return [outerText, ...this.children.map(node => node.innerText ?? node.textContent)].join("\n"); }
      });
    }
  });
  const requests = () => h.requests.filter(entry => entry.action === "translateStream");
  assert.deepEqual([...h.observed], [h.tweet]);
  h.click(h.container.querySelector(".ai-translate-btn"));
  assert.equal(requests()[0]?.text, "こんにちは世界\n内側の文章");

  const change = { type: "attributes", attributeName: "class", target: h.tweet };
  h.tweet.classList.remove("whitespace-pre-wrap");
  h.mutate(change);
  assert.deepEqual([...h.observed], [inner]);
  const innerButton = h.tweet.querySelector(".ai-translate-btn");
  assert.ok(innerButton);
  h.click(innerButton);
  assert.equal(requests()[1]?.text, "内側の文章");

  h.tweet.classList.add("whitespace-pre-wrap");
  h.mutate(change);
  assert.deepEqual([...h.observed], [h.tweet]);
  assert.equal(innerButton.isConnected, false);
  h.click(h.container.querySelector(".ai-translate-btn"));
  assert.equal(requests()[2]?.text, "こんにちは世界\n内側の文章");
});

test("removing an X content wrapper releases its auto-translation observer target", () => {
  const h = manualTranslationHarness({
    provider: "googletranslate", enableXInlineTranslation: false, enableXAutoTranslation: true
  }, { postSelector: currentPostSelector });
  assert.ok(h.observed.has(h.tweet));
  const result = h.container.querySelector(".ai-translate-result");
  assert.ok(result);
  h.container.remove();
  assert.equal(h.tweet.matches(currentPostSelector), false);
  h.mutate({ type: "childList", target: h.body, addedNodes: [], removedNodes: [h.container] });
  assert.equal(h.observed.has(h.tweet), false);
  assert.equal(h.container.querySelector(".ai-translate-result"), null);
});

test("X repositions both translations after sibling sources are reordered", () => {
  let second;
  const h = manualTranslationHarness({ provider: "googletranslate" }, {
    postSelector: currentPostSelector,
    setup({ tweet, post }) {
      second = post(currentPostSelector, "別の文章");
      tweet.after(second);
    }
  });
  const [firstButton, secondButton] = h.container.querySelectorAll(".ai-translate-btn");
  const [firstResult, secondResult] = h.container.querySelectorAll(".ai-translate-result");
  h.click(firstButton);
  second.after(h.tweet);
  h.mutate(
    { type: "childList", target: h.container, addedNodes: [], removedNodes: [h.tweet] },
    { type: "childList", target: h.container, previousSibling: second, addedNodes: [h.tweet], removedNodes: [] }
  );
  assert.deepEqual(h.container.children, [
    second, secondButton, secondResult, h.tweet, firstButton, firstResult, h.media
  ]);
  h.finish(h.requests.find(entry => entry.action === "translateStream"), "First translation");
  assert.equal(firstResult.textContent, "First translation");
});

test("X repairs placement when a Text node precedes an inserted attachment", () => {
  const h = manualTranslationHarness({ provider: "googletranslate" }, {
    postSelector: currentPostSelector
  });
  const button = h.container.querySelector(".ai-translate-btn");
  const result = h.container.querySelector(".ai-translate-result");
  const whitespace = Object.assign(h.post("", "\n"), { nodeType: 3 });
  const attachment = h.post("", "");
  h.tweet.after(whitespace, attachment);
  h.mutate({
    type: "childList", target: h.container, previousSibling: whitespace,
    addedNodes: [attachment], removedNodes: []
  });
  assert.equal(h.tweet.nextElementSibling, button);
  assert.equal(button.nextElementSibling, result);
  assert.equal(result.nextElementSibling, attachment);
});

test("X detects a changed language hint even when the text stays the same", async () => {
  const h = manualTranslationHarness({ provider: "googletranslate", targetLang: "ja", enableXAutoTranslation: true }, {
    postSelector: currentPostSelector,
    tweetText: "街頭写真",
    detect: async () => ({ isReliable: true, languages: [{ language: "ja", percentage: 99 }] })
  });
  const mutation = { type: "attributes", attributeName: "lang", target: h.tweet };
  await settleTranslation();
  assert.equal(h.container.querySelector(".ai-translate-btn"), null);

  h.tweet.lang = "zh";
  h.mutate(mutation);
  await settleTranslation();
  const button = h.container.querySelector(".ai-translate-btn");
  assert.ok(button);
  h.makeVisible();
  assert.ok(h.requests.some(entry => entry.action === "translateStream"));

  h.tweet.lang = "ja";
  h.mutate(mutation);
  await settleTranslation();
  assert.equal(button.isConnected, false);
  assert.equal(h.observed.has(h.tweet), false);
});

test("X siblings keep distinct manual and automatic results after a rescan", () => {
  let second;
  const h = manualTranslationHarness({ provider: "googletranslate", enableXAutoTranslation: true }, {
    postSelector: currentPostSelector,
    setup({ container, post }) {
      second = post(currentPostSelector, "別の文章");
      container.appendChild(second);
    }
  });
  const requests = () => h.requests.filter(entry => entry.action === "translateStream");
  const oldResults = h.container.querySelectorAll(".ai-translate-result");
  const buttons = h.container.querySelectorAll(".ai-translate-btn");
  assert.equal(buttons.length, 2);
  buttons.forEach(h.click);
  assert.deepEqual(requests().map(entry => entry.text), ["こんにちは世界", "別の文章"]);
  h.finish(requests()[1], "Second manual");
  h.finish(requests()[0], "First manual");
  assert.deepEqual(oldResults.map(result => result.textContent), ["First manual", "Second manual"]);

  h.applyConfig({ enableXInlineTranslation: false });
  assert.equal(h.container.querySelectorAll(".ai-translate-btn").length, 0);
  const newResults = h.container.querySelectorAll(".ai-translate-result");
  assert.equal(newResults.length, 2);
  assert.ok(oldResults.every(result => !result.isConnected));
  h.makeVisible(second);
  h.makeVisible(h.tweet);
  assert.deepEqual(requests().slice(2).map(entry => entry.text), ["別の文章", "こんにちは世界"]);
  h.finish(requests()[2], "Second auto");
  h.finish(requests()[3], "First auto");
  assert.deepEqual(newResults.map(result => result.textContent), ["First auto", "Second auto"]);
});

test("manual inline Chrome translation starts locally, reports progress and only saves the final result", async () => {
  const h = manualTranslationHarness();
  const button = h.container.querySelector(".ai-translate-btn");
  const result = h.container.querySelector(".ai-translate-result");
  assert.equal(button.disabled, true, "the button waits for the prepared pair");
  await settleTranslation();
  assert.equal(button.disabled, false, "the button enables once prepared");
  h.click(button);
  await settleTranslation();
  const translation = h.translations[0];
  assert.equal(translation.options.sourceLanguage, "ja");
  assert.equal(translation.options.targetLanguage, "en");
  assert.equal(translation.text, "こんにちは世界");
  assert.equal(h.requests.length, 1, "no worker request before or during local translation");
  translation.progress({ loaded: 0.5 });
  assert.equal(result.textContent, "Translating... 50%");
  assert.equal(h.requests.length, 1, "progress does not persist history");
  translation.resolve("Hello world");
  await settleTranslation();
  assert.equal(result.textContent, "Hello world");
  assert.equal(button.textContent, "Done");
  assert.equal(translation.destroyed, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests.at(-1))), {
    action: "recordLocalTranslation", text: "Hello world", error: false
  });
});

test("manual selection Chrome translation starts locally and displays and records errors", async () => {
  const h = manualTranslationHarness();
  const button = h.selection();
  await settleTranslation();
  h.click(button);
  await settleTranslation();
  const translation = h.translations[0];
  const overlay = h.body.querySelector(".ai-translate-overlay").querySelector(".ai-translate-overlay-content");
  translation.progress({ loaded: 0.25 });
  assert.equal(overlay.textContent, "Translating... 25%");
  assert.equal(h.requests.length, 1);
  translation.reject(new Error("Unsupported pair"));
  await settleTranslation();
  assert.equal(overlay.textContent, "Error: Unsupported pair");
  assert.equal(button.classList.contains("ai-translate-loading"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests.at(-1))), {
    action: "recordLocalTranslation", text: "Unsupported pair", error: true
  });
  assert.equal(h.requests.some(request => request.action === "translateStream"), false, "no cloud fallback");
});

test("late local results do not replace the timeout or persist stale history", async () => {
  const h = manualTranslationHarness();
  await settleTranslation();
  h.click(h.container.querySelector(".ai-translate-btn"));
  await settleTranslation();
  h.expire();
  h.translations[0].resolve("Late");
  await settleTranslation();
  assert.equal(h.container.querySelector(".ai-translate-result").textContent, "Error: timeout");
  assert.equal(h.requests.length, 1);
});

test("automatic Chrome and manual cloud translations still use the worker", async () => {
  const automatic = manualTranslationHarness({ enableXAutoTranslation: true });
  automatic.makeVisible();
  assert.equal(automatic.requests.at(-1).action, "translateStream");
  assert.equal(automatic.translations.length, 0);
  const cloud = manualTranslationHarness({ provider: "googletranslate" });
  cloud.click(cloud.container.querySelector(".ai-translate-btn"));
  assert.equal(cloud.requests.at(-1).action, "translateStream");
  cloud.click(cloud.selection());
  assert.equal(cloud.requests.at(-1).action, "translateStream");
  assert.equal(cloud.translations.length, 0);
});

test("prepared inline and selection clicks enter Translator.create synchronously", async () => {
  const h = manualTranslationHarness({}, { strictGesture: true });
  await settleTranslation();
  h.click(h.container.querySelector(".ai-translate-btn"));
  assert.equal(h.translations.length, 1, "inline create runs before the click handler returns");
  await settleTranslation();
  h.translations[0].resolve("Inline");
  await settleTranslation();

  const button = h.selection();
  assert.equal(button.disabled, true, "selection waits for its preparation");
  await settleTranslation();
  assert.equal(button.disabled, false, "selection enables once prepared");
  h.click(button);
  assert.equal(h.translations.length, 2, "selection create runs before the click handler returns");
  await settleTranslation();
  h.translations[1].resolve("Selection");
  await settleTranslation();
  assert.equal(h.requests.filter(request => request.action === "recordLocalTranslation").length, 2);
});

test("the inline button waits for its prepared pair before the first click", async () => {
  let resolveAvailability;
  const h = manualTranslationHarness({}, {
    strictGesture: true,
    availability: () => new Promise(resolve => { resolveAvailability = resolve; })
  });
  const button = h.container.querySelector(".ai-translate-btn");
  assert.equal(button.disabled, true, "button waits for the prepared pair");
  h.click(button);
  assert.equal(h.translations.length, 0, "a click before preparation cannot start translation");
  resolveAvailability("downloadable");
  await settleTranslation();
  assert.equal(button.disabled, false, "button enables once prepared");
  h.click(button);
  assert.equal(h.translations.length, 1, "the first enabled click creates the translator synchronously");
  await settleTranslation();
  h.translations[0].resolve("Hello");
  await settleTranslation();
  assert.equal(h.container.querySelector(".ai-translate-result").textContent, "Hello");
});

test("inline translation keeps rendered line breaks for the provider", async () => {
  const h = manualTranslationHarness({ provider: "googletranslate" }, {
    tweetText: "一行目\n\n二行目",
    tweetInnerText: "一行目\n\n二行目"
  });
  h.click(h.container.querySelector(".ai-translate-btn"));
  const request = h.requests.find((entry) => entry.action === "translateStream");
  assert.ok(request, "cloud providers still receive the request");
  assert.equal(request.text, "一行目\n\n二行目", "paragraph breaks from innerText are preserved");
});

test("page language hints resolve Han-only inline posts", async () => {
  const h = manualTranslationHarness({ sourceLang: "auto" }, {
    tweetText: "衣装門前仲町",
    tweetInnerText: "衣装門前仲町",
    tweetLang: "ja"
  });
  const button = h.container.querySelector(".ai-translate-btn");
  await settleTranslation();
  h.click(button);
  await settleTranslation();
  assert.equal(h.translations.length, 1, "the annotated pair is prepared before the click");
  assert.equal(h.translations[0].options.sourceLanguage, "ja");
  assert.equal(h.translations[0].options.targetLanguage, "en");
});

test("automatic translation uses the same rendered multiline text as detection", async () => {
  const h = manualTranslationHarness({ provider: "googletranslate", sourceLang: "auto", enableXAutoTranslation: true }, {
    tweetText: "Guten MorgenWie geht es Ihnen?",
    tweetInnerText: "Guten Morgen\nWie geht es Ihnen?",
    tweetLang: "",
    detect: async () => ({ isReliable: true, languages: [{ language: "de", percentage: 100 }] })
  });
  await settleTranslation();
  h.makeVisible();
  const request = h.requests.find(entry => entry.action === "translateStream");
  assert.ok(request, "same-script multiline foreign post must be enqueued");
  assert.equal(request.text, "Guten Morgen\nWie geht es Ihnen?");
});

test("automatic local translation sends the post hint and the document bridge forwards it", async () => {
  const h = manualTranslationHarness({ sourceLang: "auto", enableXAutoTranslation: true }, {
    tweetText: "衣装門前仲町", tweetLang: "ja"
  });
  h.makeVisible();
  const request = h.requests.find(entry => entry.action === "translateStream");
  assert.ok(request);
  assert.equal(request.languageHint, "ja");
  let args;
  h.context.AITranslateLanguage.translateLocally = async (...values) => {
    args = values;
    return "Costume";
  };
  const result = await h.receiveLocal({ action: "translateLocally", text: request.text,
    sourceLang: request.sourceLang, targetLang: request.targetLang, languageHint: request.languageHint });
  assert.equal(result.ok, true);
  assert.equal(args[4], "ja");
});
