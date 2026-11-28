// Shared by extension documents and isolated content scripts.
(() => {
  const LANGUAGE_DETECTION_CACHE_LIMIT = 128;
  // Document-local LRU: entries contain only the sampled text and detector
  // result. Share pending calls too, and never persist them to storage.
  const detectionCache = new Map();

  function normalizeLanguage(code) {
    const base = String(code || "").toLowerCase().split(/[-_]/)[0];
    return base === "iw" ? "he" : base === "in" ? "id" : base;
  }

  function normalizeTranslatorLanguage(code) {
    if (/^zh[-_](?:hant|tw|hk|mo)(?:[-_]|$)/i.test(String(code))) return "zh-Hant";
    return normalizeLanguage(code);
  }

  // Script families narrow a detection result: CLD often reports a Latin guess
  // for short posts, and Han-only text is ambiguous between Chinese and
  // Japanese. A compatible dominant script is required for every accepted
  // result; the script is strong evidence on its own for non-Latin writing.
  const LANGUAGE_SCRIPTS = {
    en: ["Latin"], fr: ["Latin"], de: ["Latin"], es: ["Latin"], pt: ["Latin"],
    it: ["Latin"], tr: ["Latin"], nl: ["Latin"], pl: ["Latin"], sv: ["Latin"],
    da: ["Latin"], no: ["Latin"], nb: ["Latin"], fi: ["Latin"], cs: ["Latin"],
    sk: ["Latin"], ro: ["Latin"], hu: ["Latin"], id: ["Latin"], ms: ["Latin"],
    vi: ["Latin"], tl: ["Latin"], hr: ["Latin"], sl: ["Latin"], lt: ["Latin"],
    lv: ["Latin"], et: ["Latin"],
    ru: ["Cyrillic"], uk: ["Cyrillic"], bg: ["Cyrillic"], sr: ["Cyrillic"],
    mk: ["Cyrillic"], be: ["Cyrillic"],
    ja: ["Kana", "Han"], zh: ["Han"], "zh-Hant": ["Han"], ko: ["Hangul", "Han"],
    ar: ["Arabic"], fa: ["Arabic"], ur: ["Arabic"], he: ["Hebrew"],
    el: ["Greek"], th: ["Thai"], hi: ["Devanagari"], bn: ["Bengali"]
  };

  // Distinctive function words. Short Latin posts are the main source of CLD
  // false positives (English copy detected as German, etc.), so a Latin guess
  // needs at least one of the language's own function words unless CLD is
  // confident (reliable and 80%+).
  const LATIN_FUNCTION_WORDS = {
    en: ["the", "and", "to", "of", "is", "are", "it", "this", "that", "with", "for", "you",
      "your", "was", "were", "here", "there", "what", "how", "not", "have", "has", "do",
      "does", "did", "can", "will", "would", "should", "be", "been", "from", "by", "my",
      "we", "they", "he", "she", "in", "on", "at", "just", "very", "really", "like",
      "love", "good", "nice", "sounds", "thanks", "thank", "please", "let", "let's"],
    fr: ["le", "les", "des", "du", "et", "est", "que", "qui", "pour", "avec", "dans", "sur",
      "je", "tu", "il", "elle", "nous", "vous", "comment", "bonjour", "merci", "très",
      "bien", "oui", "cette", "sont", "pas"],
    de: ["der", "die", "das", "und", "ist", "nicht", "mit", "für", "auf", "ein", "eine",
      "ich", "du", "wir", "ihr", "wie", "geht", "dir", "mir", "tag", "guten", "danke",
      "bitte", "sehr", "gut", "auch", "aber", "oder", "was", "wo"],
    es: ["los", "las", "del", "que", "por", "para", "con", "hola", "qué", "tal", "muy",
      "bien", "gracias", "pero", "como", "ustedes", "nosotros", "esta", "este", "son", "una"],
    pt: ["dos", "das", "uma", "que", "por", "para", "com", "não", "você", "olá", "muito",
      "bem", "obrigado", "sim", "mas", "como", "esta", "este", "são"],
    it: ["gli", "una", "che", "per", "con", "non", "ciao", "molto", "bene", "grazie", "sì",
      "ma", "come", "sono", "questo", "questa"],
    tr: ["bir", "bu", "için", "ile", "değil", "ben", "sen", "biz", "siz", "nasıl", "çok",
      "iyi", "evet", "hayır", "ama", "gibi", "merhaba", "teşekkürler"]
  };

  function letterScript(ch) {
    if (/\p{Script=Latin}/u.test(ch)) return "Latin";
    if (/\p{Script=Cyrillic}/u.test(ch)) return "Cyrillic";
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) return "Kana";
    if (/\p{Script=Han}/u.test(ch)) return "Han";
    if (/\p{Script=Hangul}/u.test(ch)) return "Hangul";
    if (/\p{Script=Greek}/u.test(ch)) return "Greek";
    if (/\p{Script=Arabic}/u.test(ch)) return "Arabic";
    if (/\p{Script=Hebrew}/u.test(ch)) return "Hebrew";
    if (/\p{Script=Thai}/u.test(ch)) return "Thai";
    if (/\p{Script=Devanagari}/u.test(ch)) return "Devanagari";
    return "Other";
  }

  function dominantScript(sample) {
    const counts = {};
    let total = 0;
    for (const ch of sample) {
      if (!/\p{L}/u.test(ch)) continue;
      total += 1;
      const script = letterScript(ch);
      counts[script] = (counts[script] || 0) + 1;
    }
    let script = "Other";
    let max = 0;
    for (const [name, count] of Object.entries(counts)) {
      if (count > max) {
        max = count;
        script = name;
      }
    }
    return { script, total };
  }

  function scriptCompatible(language, dominant) {
    const expected = LANGUAGE_SCRIPTS[language];
    return !expected || expected.includes(dominant);
  }

  function isLatinLanguage(language, dominant) {
    const expected = LANGUAGE_SCRIPTS[language];
    if (expected) return expected.includes("Latin");
    return dominant === "Latin";
  }

  function hasFunctionWord(language, sample) {
    const words = LATIN_FUNCTION_WORDS[language];
    if (!words) return false;
    const tokens = new Set(String(sample).toLowerCase().match(/[\p{L}']+/gu) || []);
    return words.some((word) => tokens.has(word));
  }

  // A page-declared language (X/Twitter posts carry lang) is authoritative
  // only when the post's writing system matches it.
  function resolveLanguageHint(hint, dominant) {
    if (!hint) return null;
    const language = normalizeTranslatorLanguage(hint);
    if (!language || language === "und" || !/^(?:[a-z]{2,3}|zh-Hant)$/.test(language)) return null;
    const expected = LANGUAGE_SCRIPTS[language];
    if (expected && !expected.includes(dominant)) return null;
    return language;
  }

  // CLD can be unreliable on short strings such as kana-only Japanese.
  // Kana and Hangul provide distinctive evidence, unlike Latin, Cyrillic
  // or Han-only text. Ignore punctuation/digits and require dominance.
  function detectDistinctiveScript(sample) {
    let letters = 0;
    let kana = 0;
    let han = 0;
    let hangul = 0;
    for (const ch of sample) {
      if (!/\p{L}/u.test(ch)) continue;
      letters++;
      if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) kana++;
      else if (/\p{Script=Han}/u.test(ch)) han++;
      else if (/\p{Script=Hangul}/u.test(ch)) hangul++;
    }
    if (!letters) return null;
    if (kana > 0 && (kana + han) / letters >= 0.8) return "ja";
    if (hangul / letters >= 0.8) return "ko";
    return null;
  }

  async function detectReliableLanguage(text, hint) {
    if (!String(text).trim()) return null;
    // Normalize for detection only (e.g. half-width ｶﾀｶﾅ). The translation
    // receives the original text, so formatting and compatibility forms stay intact.
    // Links, hashtags, mentions and emoji asset URLs are not linguistic
    // evidence: an English tag run inside a Russian or Japanese post can push
    // the dominant language below the confidence threshold and make the whole
    // post untranslatable. Strip them from CLD/script analysis only.
    const normalized = String(text).normalize("NFKC");
    const withoutLinks = normalized.replace(/https?:\/\/[^\s<>()\[\]{}]+/giu, " ");
    const withoutTags = withoutLinks.replace(/(^|[^\p{L}\p{N}_])[#@][\p{L}\p{N}_]+/gu, "$1 ");
    // Keep the tags when they are the only letters (e.g. a post that is just "#日本語").
    const sample = (/\p{L}/u.test(withoutTags) ? withoutTags : withoutLinks)
      .trim()
      .slice(0, 4096);
    if (!/\p{L}/u.test(sample)) return null;
    const hinted = resolveLanguageHint(hint, dominantScript(sample).script);
    if (hinted) return hinted;
    if (!globalThis.chrome?.i18n?.detectLanguage) return detectDistinctiveScript(sample);
    const cached = detectionCache.get(sample);
    if (cached) {
      detectionCache.delete(sample);
      detectionCache.set(sample, cached);
      return cached.promise;
    }
    const entry = {};
    entry.promise = detectLanguageSample(sample).then(({ language, cacheable }) => {
      // Don't turn transient timeout/API failures into cached uncertainty.
      if (!cacheable && detectionCache.get(sample) === entry) detectionCache.delete(sample);
      return language;
    });
    detectionCache.set(sample, entry);
    while (detectionCache.size > LANGUAGE_DETECTION_CACHE_LIMIT) {
      detectionCache.delete(detectionCache.keys().next().value);
    }
    return entry.promise;
  }

  async function detectLanguageSample(sample) {
    const fallback = () => detectDistinctiveScript(sample);
    const profile = dominantScript(sample);
    let timeout;
    try {
      const result = await Promise.race([
        chrome.i18n.detectLanguage(sample),
        new Promise((resolve) => { timeout = setTimeout(() => resolve(null), 1500); })
      ]);
      if (!result || !Array.isArray(result.languages) || result.languages.length === 0) {
        return { language: fallback(), cacheable: false };
      }
      const best = [...result.languages].sort((a, b) => b.percentage - a.percentage)[0];
      const language = normalizeTranslatorLanguage(best?.language);
      if (!language || language === "und" || !/^(?:[a-z]{2,3}|zh-Hant)$/.test(language)) {
        return { language: fallback(), cacheable: true };
      }
      // CLD flags almost every short post as unreliable, and a 100% guess can
      // still be wrong (English detected as German). Accept when the writing
      // system matches and either CLD is confident or the language leaves
      // lexical evidence; the script alone is enough for non-Latin writing.
      const confident = result.isReliable && best.percentage >= 80;
      const latin = isLatinLanguage(language, profile.script);
      const accepted = scriptCompatible(language, profile.script)
        && (confident || (latin ? hasFunctionWord(language, sample) : true));
      return { language: accepted ? language : fallback(), cacheable: true };
    } catch (_) {
      return { language: fallback(), cacheable: false };
    } finally {
      clearTimeout(timeout);
    }
  }

  const AVAILABILITY_CACHE_TTL_MS = 5000;
  const AVAILABILITY_CACHE_LIMIT = 64;
  const AVAILABILITY_TIMEOUT_MS = 10000;
  const availabilityCache = new Map();
  const pendingAvailability = new Map();

  // Reuse recent results only while preparing manual controls; worker-driven
  // translation needs fresh status (e.g. immediately after a manual download).
  // Concurrent checks are shared in either path.
  async function checkPairAvailability(api, pair, reuseRecent) {
    const key = JSON.stringify(pair);
    const cached = availabilityCache.get(key);
    if (reuseRecent && cached && Date.now() - cached.at < AVAILABILITY_CACHE_TTL_MS) return cached.availability;
    let pending = pendingAvailability.get(key);
    if (!pending) {
      let timeoutId;
      pending = Promise.race([
        Promise.resolve(api.availability(pair)),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error("Chrome Translator availability check timed out. Try again.")), AVAILABILITY_TIMEOUT_MS);
        })
      ]).then((availability) => {
        availabilityCache.set(key, { availability, at: Date.now() });
        while (availabilityCache.size > AVAILABILITY_CACHE_LIMIT) {
          availabilityCache.delete(availabilityCache.keys().next().value);
        }
        return availability;
      }).finally(() => {
        clearTimeout(timeoutId);
        pendingAvailability.delete(key);
      });
      pendingAvailability.set(key, pending);
    }
    return pending;
  }

  async function prepareLocalTranslation(text, sourceLang, targetLang, reuseRecent = false, hint = "") {
    const api = globalThis.Translator;
    if (!api?.availability || !api?.create) {
      throw new Error("Chrome Built-in Translator is unavailable in this document. Use a supported desktop Chrome (138+) or choose another provider.");
    }
    const source = sourceLang === "auto" || !sourceLang
      ? await detectReliableLanguage(text, hint) : normalizeTranslatorLanguage(sourceLang);
    const target = normalizeTranslatorLanguage(targetLang);
    if (!source) throw new Error("Could not reliably detect the source language. Select it explicitly.");
    if (source === target) return { api, pair: null };
    const pair = { sourceLanguage: source, targetLanguage: target };
    const availability = await checkPairAvailability(api, pair, reuseRecent);
    if (availability === "unavailable") {
      throw new Error("Chrome Built-in Translator does not support this language pair or device. Choose another provider.");
    }
    return { api, pair, availability };
  }

  function activationError() {
    const error = new Error("Chrome needs a user gesture for this language pair. Click the translate button again on this page or use Quick Translate in the popup.");
    error.code = "translator-user-activation";
    return error;
  }

  // Chrome's built-in Japanese model returns only the first line of a
  // multi-line or space-separated input (verified against Chrome 158), so
  // paragraph/sentence segments are translated individually and re-joined.
  const MAX_TRANSLATION_SEGMENTS = 12;
  function splitTranslationSegments(text) {
    const lines = String(text).split(/\n+/u);
    const segments = [];
    lines.forEach((line, lineIndex) => {
      const sentences = line.split(/(?<=[。！？])/u).map((sentence) => sentence.trim()).filter(Boolean);
      sentences.forEach((sentence, sentenceIndex) => {
        const endsLine = sentenceIndex === sentences.length - 1;
        segments.push({
          text: sentence,
          join: endsLine ? (lineIndex === lines.length - 1 ? "" : "\n") : " "
        });
      });
    });
    return segments;
  }

  function clampTranslationSegments(segments) {
    if (segments.length <= MAX_TRANSLATION_SEGMENTS) return segments;
    const head = segments.slice(0, MAX_TRANSLATION_SEGMENTS - 1);
    const tail = segments.slice(MAX_TRANSLATION_SEGMENTS - 1)
      .map((segment) => segment.text + segment.join).join(" ");
    return [...head, { text: tail, join: "" }];
  }

  // No awaits before create(): a prepared manual click starts the native
  // download in its original event handler.
  async function translatePrepared(text, { api, pair, availability }, onProgress) {
    if (!pair) return text;
    if (availability !== "available" && !globalThis.navigator?.userActivation?.isActive) {
      throw activationError();
    }
    let translator;
    try {
      try {
        translator = await api.create({
          ...pair,
          ...(onProgress ? { monitor(monitor) {
            monitor.addEventListener("downloadprogress", (event) => onProgress(event.loaded));
          } } : {})
        });
      } catch (error) {
        // A previously available pair may no longer be available when clicked.
        if (error?.name === "NotAllowedError" && !globalThis.navigator?.userActivation?.isActive) {
          throw activationError();
        }
        throw error;
      }
      const segments = clampTranslationSegments(splitTranslationSegments(text));
      if (segments.length <= 1) {
        const result = await translator.translate(segments[0]?.text || text);
        if (typeof result !== "string" || !result.trim()) throw new Error("Chrome Translator returned an empty response.");
        return result;
      }
      let output = "";
      for (const segment of segments) {
        const piece = await translator.translate(segment.text);
        if (typeof piece !== "string" || !piece.trim()) throw new Error("Chrome Translator returned an empty response.");
        output += piece.trim() + segment.join;
      }
      return output.trim();
    } finally {
      translator?.destroy?.();
    }
  }

  // Translator is a document API (not exposed in MV3 service workers).
  async function translateLocally(text, sourceLang, targetLang, onProgress, hint = "") {
    return translatePrepared(text, await prepareLocalTranslation(text, sourceLang, targetLang, false, hint), onProgress);
  }

  // One preparation per manual control, tied to its exact input and pair.
  // A click while preparation is still pending can finish it; if the gesture
  // expires, keep the prepared pair ready for a fresh explicit click.
  function createManualTranslationPreparation() {
    let current;
    function clear() { current = undefined; }
    function prepare(text, sourceLang, targetLang, hint = "") {
      if (current?.text === text && current.sourceLang === sourceLang
        && current.targetLang === targetLang && current.hint === hint) {
        return current;
      }
      const entry = { text, sourceLang, targetLang, hint };
      current = entry;
      entry.pending = prepareLocalTranslation(text, sourceLang, targetLang, true, hint).then(
        value => { entry.value = value; },
        error => { entry.failed = true; entry.error = error; }
      );
      return entry;
    }
    async function translate(text, sourceLang, targetLang, onProgress, hint = "") {
      const entry = prepare(text, sourceLang, targetLang, hint);
      try {
        if (!entry.value && !entry.failed) await entry.pending;
        if (entry.failed) throw entry.error;
        return await translatePrepared(text, entry.value, onProgress);
      } catch (error) {
        // Retain only the preparation needed to retry with a new gesture.
        if (current === entry && error?.code !== "translator-user-activation") clear();
        throw error;
      }
    }
    return { prepare, translate, clear };
  }

  globalThis.AITranslateLanguage = { normalizeLanguage, detectReliableLanguage, translateLocally, createManualTranslationPreparation };
})();
