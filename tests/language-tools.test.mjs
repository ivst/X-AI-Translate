import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../language-tools.js", import.meta.url), "utf8");

function tools({ result, detect, translator, active = false, now, timers } = {}) {
  const context = vm.createContext({
    chrome: { i18n: { detectLanguage: detect || (async () => result) } },
    Translator: translator, navigator: { userActivation: typeof active === "object" ? active : { isActive: active } },
    setTimeout: timers?.setTimeout || setTimeout, clearTimeout: timers?.clearTimeout || clearTimeout,
    ...(now ? { __now: now } : {})
  });
  if (now) vm.runInContext("Date.now = () => __now();", context);
  vm.runInContext(source, context);
  return context.AITranslateLanguage;
}

test("language detection accepts reliable dominant languages and rejects uncertainty", async () => {
  const german = tools({ result: { isReliable: true, languages: [{ language: "de", percentage: 95 }] } });
  assert.equal(await german.detectReliableLanguage("Guten Morgen"), "de");
  const uncertain = tools({ result: { isReliable: true, languages: [{ language: "en", percentage: 60 }] } });
  assert.equal(await uncertain.detectReliableLanguage("mixed text"), null);
  const unreliable = tools({ result: { isReliable: false, languages: [{ language: "ru", percentage: 100 }] } });
  assert.equal(await unreliable.detectReliableLanguage("текст"), "ru", "Cyrillic script is strong evidence");
  const unknown = tools({ result: { isReliable: true, languages: [{ language: "und", percentage: 100 }] } });
  assert.equal(await unknown.detectReliableLanguage("123"), null);
  const traditional = tools({ result: { isReliable: true, languages: [{ language: "zh-TW", percentage: 100 }] } });
  assert.equal(await traditional.detectReliableLanguage("繁體中文"), "zh-Hant");
});

test("unreliable Latin guesses need lexical evidence", async () => {
  const english = tools({ result: { isReliable: false, languages: [{ language: "en", percentage: 100 }] } });
  assert.equal(await english.detectReliableLanguage("Fun to play with it here👇🏻"), "en");
  const german = tools({ result: { isReliable: false, languages: [{ language: "de", percentage: 100 }] } });
  assert.equal(await german.detectReliableLanguage("Cyberpunk wolfie"), null, "no German function words");
  assert.equal(await german.detectReliableLanguage("Guten Tag, wie geht es dir?"), "de");
  const sundanese = tools({ result: { isReliable: false, languages: [{ language: "su", percentage: 100 }] } });
  assert.equal(await sundanese.detectReliableLanguage("Sounds good"), null, "unknown Latin languages need confidence");
  const french = tools({ result: { isReliable: false, languages: [{ language: "fr", percentage: 100 }] } });
  assert.equal(await french.detectReliableLanguage("Bonjour, comment ça va?"), "fr");
});

test("non-Latin scripts accept unreliable results and page hints", async () => {
  const russian = tools({ result: { isReliable: false, languages: [{ language: "ru", percentage: 100 }] } });
  assert.equal(await russian.detectReliableLanguage("Привет, как дела?"), "ru");
  const japanese = tools({ result: { isReliable: false, languages: [{ language: "ja", percentage: 100 }] } });
  assert.equal(await japanese.detectReliableLanguage("こんにちは、元気ですか？"), "ja");
  const han = tools({ result: { isReliable: false, languages: [{ language: "zh", percentage: 100 }] } });
  assert.equal(await han.detectReliableLanguage("衣装門前仲町"), "zh", "Han-only text follows CLD");
  assert.equal(await han.detectReliableLanguage("衣装門前仲町", "ja"), "ja", "the page hint wins for Han-only text");
  assert.equal(await han.detectReliableLanguage("衣装門前仲町", "en"), "zh", "a script-mismatched hint is ignored");
  assert.equal(await han.detectReliableLanguage("пост", "ja"), null, "a hint cannot override the visible script");
});

test("language detection deduplicates in-flight and completed samples, evicts old entries", async () => {
  let calls = 0;
  const t = tools({ detect: async () => {
    calls++;
    return { isReliable: true, languages: [{ language: "de", percentage: 100 }] };
  } });
  assert.deepEqual(await Promise.all([t.detectReliableLanguage("same"), t.detectReliableLanguage("same")]), ["de", "de"]);
  assert.equal(await t.detectReliableLanguage("same"), "de");
  assert.equal(calls, 1);
  for (let i = 0; i < 128; i++) await t.detectReliableLanguage("sample " + i);
  await t.detectReliableLanguage("same");
  assert.equal(calls, 130, "oldest sample is evicted from the bounded cache");
});

test("language detection retries transient failures but caches genuine uncertainty", async () => {
  let calls = 0;
  const t = tools({ detect: async () => {
    if (++calls === 1) throw new Error("Temporary failure");
    return { isReliable: false, languages: [{ language: "de", percentage: 60 }] };
  } });
  assert.equal(await t.detectReliableLanguage("mixed"), null);
  assert.equal(await t.detectReliableLanguage("mixed"), null);
  assert.equal(await t.detectReliableLanguage("mixed"), null);
  assert.equal(calls, 2);
});

test("Chrome local provider uses the detected pair and releases its translator", async () => {
  let pair, destroyed = 0;
  const t = tools({
    result: { isReliable: true, languages: [{ language: "ja", percentage: 100 }] },
    translator: {
      async availability(options) { pair = options; return "available"; },
      async create() { return { translate: async () => "Hello", destroy() { destroyed++; } }; }
    }
  });
  assert.equal(await t.translateLocally("こんにちは", "auto", "en"), "Hello");
  assert.equal(pair.sourceLanguage, "ja");
  assert.equal(pair.targetLanguage, "en");
  assert.equal(destroyed, 1);
});

test("short Japanese kana including half-width Katakana uses a safe script fallback", async () => {
  const raw = "ドレミファソラシド。ｼｮｳ";
  let pair, sample;
  const calls = [];
  const t = tools({
    detect: async text => {
      sample = text;
      return { isReliable: false, languages: [{ language: "und", percentage: 100 }] };
    },
    translator: {
      async availability(options) { pair = options; return "available"; },
      async create() { return { translate: async text => { calls.push(text); return "Do re mi"; }, destroy() {} }; }
    }
  });
  assert.equal(await t.translateLocally(raw, "auto", "ru"), "Do re mi Do re mi");
  assert.equal(pair.sourceLanguage, "ja");
  assert.equal(pair.targetLanguage, "ru");
  assert.equal(sample, "ドレミファソラシド。ショウ", "normalize half-width kana for detection only");
  assert.deepEqual(calls, ["ドレミファソラシド。", "ｼｮｳ"], "each sentence segment is translated");
  assert.equal(await t.detectReliableLanguage("ｼｮｳ"), "ja");
  assert.equal(await t.detectReliableLanguage("日本語です"), "ja");
  assert.equal(await t.detectReliableLanguage("안녕"), "ko");
  assert.equal(await t.detectReliableLanguage("日本語"), null, "Han-only text is ambiguous");
  assert.equal(await t.detectReliableLanguage("hello"), null, "Latin-only text is ambiguous");
  assert.equal(await t.detectReliableLanguage("Привет"), null, "Cyrillic-only text is ambiguous");
  assert.equal(await t.detectReliableLanguage("あ hello"), null, "one kana in mostly foreign text is insufficient");
});

test("emoji asset URLs and other link destinations are ignored only for language detection", async () => {
  const raw = "ろりぽっぷむらさきさん[🍭](https://abs.twimg.com/emoji/v2/svg/1f36d.svg)[💜](https://abs.twimg.com/emoji/v2/svg/1f49c.svg)[🐰](https://abs.twimg.com/emoji/v2/svg/1f430.svg)";
  let sample, pair, translatedInput;
  const t = tools({
    detect: async text => {
      sample = text;
      // Even a confident but incorrect Latin result must not be driven by URLs.
      if (text.includes("https://")) return { isReliable: true, languages: [{ language: "en", percentage: 100 }] };
      return { isReliable: false, languages: [{ language: "und", percentage: 100 }] };
    },
    translator: {
      async availability(options) { pair = options; return "available"; },
      async create() { return { translate: async text => { translatedInput = text; return "Lollipop"; }, destroy() {} }; }
    }
  });
  assert.equal(await t.translateLocally(raw, "auto", "ru"), "Lollipop");
  assert.equal(pair.sourceLanguage, "ja");
  assert.equal(pair.targetLanguage, "ru");
  assert.ok(sample.includes("ろりぽっぷむらさきさん"));
  assert.ok(!sample.includes("https://"));
  assert.equal(translatedInput, raw, "URLs are preserved for translation");
  assert.equal(await t.detectReliableLanguage("こんにちは https://example.com/very-long-english-link"), "ja");
  assert.equal(await t.detectReliableLanguage("https://example.com/english 🍭"), null, "URL and emoji alone carry no language evidence");
  assert.equal(await t.detectReliableLanguage("[日本語](https://example.com)"), null, "Han-only visible text stays ambiguous");
});

test("hashtags and mentions do not dilute language detection", async () => {
  const japanese = "＼次回予告！／\n「#AKB48のささやきラジオ ～たぶん山梨、石川、福井、山口でしか流れないから！」 11月16日も #山内瑞葵 @MizukiYamauchi さんと #髙橋彩音 @__ayn1230 さんでお送りします！お楽しみに～！\n\n#AKB48　#YBSラジオ\n\n11/23/月 19:30-20:00📱radiko\nhttps://radiko.jp/share/?sid=YBS&t=20261123193000";
  const russian = "Инфолды со своим оффлайн инвентом меня расстроили, поэтому я попросила друга в Японии заказать мне Nici волка 🥹#BringValkoBack #Valkoisloved #NoValkoNoMoney";
  const samples = [];
  const t = tools({
    detect: async (sample) => {
      samples.push(sample);
      // Simulate CLD on the raw post: the English tag run dilutes the dominant language.
      if (/MizukiYamauchi|BringValkoBack/.test(sample)) {
        return { isReliable: true, languages: [{ language: "en", percentage: 55 }, { language: "ja", percentage: 45 }] };
      }
      return sample.includes("Инфолды")
        ? { isReliable: true, languages: [{ language: "ru", percentage: 96 }, { language: "en", percentage: 4 }] }
        : { isReliable: true, languages: [{ language: "ja", percentage: 97 }, { language: "en", percentage: 3 }] };
    }
  });
  assert.equal(await t.detectReliableLanguage(japanese), "ja");
  assert.equal(await t.detectReliableLanguage(russian), "ru");
  assert.equal(samples.some(sample => /MizukiYamauchi|BringValkoBack/.test(sample)), false,
    "hashtags and mentions must not reach the detector");
  assert.ok(samples.every(sample => !sample.includes("https://")));
  assert.equal(await t.detectReliableLanguage("#日本語"), "ja", "a tag-only post still detects");
  assert.equal(await t.detectReliableLanguage("https://radiko.jp/share/?sid=YBS 🍭"), null);
});

test("mixed-script posts with tags still translate from auto detection", async () => {
  const japanese = "＼次回予告！／\n「#AKB48のささやきラジオ ～たぶん山梨、石川、福井、山口でしか流れないから！」 11月16日も #山内瑞葵 @MizukiYamauchi さんと #髙橋彩音 @__ayn1230 さんでお送りします！お楽しみに～！\n\n#AKB48　#YBSラジオ\n\n11/23/月 19:30-20:00📱radiko\nhttps://radiko.jp/share/?sid=YBS&t=20261123193000";
  let pair;
  const calls = [];
  const t = tools({
    detect: async (sample) => (/MizukiYamauchi|#AKB48/.test(sample)
      ? { isReliable: true, languages: [{ language: "en", percentage: 55 }, { language: "ja", percentage: 45 }] }
      : { isReliable: true, languages: [{ language: "ja", percentage: 97 }, { language: "en", percentage: 3 }] }),
    translator: {
      async availability(options) { pair = options; return "available"; },
      async create() { return { translate: async text => { calls.push(text); return text; }, destroy() {} }; }
    }
  });
  const output = await t.translateLocally(japanese, "auto", "en");
  assert.equal(pair.sourceLanguage, "ja");
  assert.equal(pair.targetLanguage, "en");
  assert.ok(calls.length > 1, "multi-line posts are translated per segment");
  assert.equal(output.replace(/\s+/gu, ""), japanese.replace(/\s+/gu, ""), "every segment is translated");
});

test("Chrome local provider reports unavailable API, pair, and activation without fallback", async () => {
  await assert.rejects(tools().translateLocally("text", "en", "ru"), /unavailable/);
  const unavailable = tools({ translator: { availability: async () => "unavailable", create() { assert.fail(); } } });
  await assert.rejects(unavailable.translateLocally("text", "en", "ru"), /does not support/);
  const downloadable = { availability: async () => "downloadable", create: async () => ({ translate: async () => "result", destroy() {} }) };
  await assert.rejects(tools({ translator: downloadable }).translateLocally("text", "en", "ru"), /user gesture/);
  assert.equal(await tools({ translator: downloadable, active: true }).translateLocally("text", "en", "ru"), "result");
  await assert.rejects(tools({ translator: downloadable }).translateLocally("text", "auto", "ru"), /reliably detect/);
  const downloading = { ...downloadable, availability: async () => "downloading" };
  await assert.rejects(tools({ translator: downloading }).translateLocally("text", "en", "ru"), /user gesture/);
});

test("manual preparation resolves auto detection before a strict click and ignores stale preparations", async () => {
  const pending = new Map();
  const active = { isActive: false };
  const created = [];
  const t = tools({
    active,
    detect: text => new Promise(resolve => pending.set(text, resolve)),
    translator: {
      async availability() { return "downloadable"; },
      async create(pair) {
        assert.equal(active.isActive, true);
        created.push(pair);
        return { translate: async text => text };
      }
    }
  });
  const manual = t.createManualTranslationPreparation();
  const old = manual.prepare("Bonjour", "auto", "en");
  const next = manual.prepare("こんにちは", "auto", "ru");
  pending.get("こんにちは")({ isReliable: true, languages: [{ language: "ja", percentage: 100 }] });
  await next.pending;
  pending.get("Bonjour")({ isReliable: true, languages: [{ language: "fr", percentage: 100 }] });
  await old.pending;
  active.isActive = true;
  const translated = manual.translate("こんにちは", "auto", "ru");
  active.isActive = false;
  assert.equal(created.length, 1, "create occurs before any await in the click");
  assert.equal(created[0].sourceLanguage, "ja");
  assert.equal(created[0].targetLanguage, "ru");
  assert.equal(await translated, "こんにちは");
});

test("preparation failures can be retried rather than cached permanently", async () => {
  let checks = 0;
  const t = tools({
    active: true,
    translator: {
      async availability() {
        if (++checks === 1) throw new Error("Transient failure");
        return "downloadable";
      },
      async create() { return { translate: async () => "ok" }; }
    }
  });
  const manual = t.createManualTranslationPreparation();
  await manual.prepare("text", "en", "ru").pending;
  await assert.rejects(manual.translate("text", "en", "ru"), /Transient failure/);
  assert.equal(await manual.translate("text", "en", "ru"), "ok");
  assert.equal(checks, 2);
});

test("availability checks are coalesced across buttons for the same pair", async () => {
  let checks = 0;
  let clock = 1000;
  const t = tools({
    active: true,
    now: () => clock,
    translator: {
      async availability() { checks++; return "downloadable"; },
      async create() { return { translate: async text => text }; }
    }
  });
  const first = t.createManualTranslationPreparation();
  const second = t.createManualTranslationPreparation();
  await Promise.all([
    first.prepare("one", "en", "ru").pending,
    second.prepare("two", "en", "ru").pending
  ]);
  assert.equal(checks, 1, "concurrent preparations share one availability check");
  await t.createManualTranslationPreparation().prepare("three", "en", "ru").pending;
  assert.equal(checks, 1, "a burst of buttons reuses the recent result");
  clock += 6000;
  await t.createManualTranslationPreparation().prepare("four", "en", "ru").pending;
  assert.equal(checks, 2, "the cached status expires");
});

test("worker translation uses fresh availability immediately after a manual download", async () => {
  const active = { isActive: false };
  let availability = "downloadable";
  let checks = 0;
  const t = tools({
    active,
    now: () => 1000,
    translator: {
      async availability() { checks++; return availability; },
      async create() {
        assert.ok(active.isActive || availability === "available");
        availability = "available";
        return { translate: async text => text };
      }
    }
  });
  const manual = t.createManualTranslationPreparation();
  await manual.prepare("manual", "en", "ru").pending;
  active.isActive = true;
  assert.equal(await manual.translate("manual", "en", "ru"), "manual");
  active.isActive = false;
  assert.equal(await t.translateLocally("automatic", "en", "ru"), "automatic");
  assert.equal(checks, 2, "non-gesture request must not reuse the pre-download status");
});

test("a hung availability check times out, releases the shared promise and allows a retry", async () => {
  let timeout;
  let resolveOld;
  let checks = 0;
  const t = tools({
    active: true,
    timers: { setTimeout(callback) { timeout = callback; return 1; }, clearTimeout() {} },
    translator: {
      availability() {
        if (++checks === 1) return new Promise(resolve => { resolveOld = resolve; });
        return Promise.resolve("available");
      },
      async create() { return { translate: async () => "Recovered" }; }
    }
  });
  const first = t.createManualTranslationPreparation();
  const second = t.createManualTranslationPreparation();
  const pending = first.prepare("first", "en", "ru").pending;
  const shared = second.prepare("second", "en", "ru").pending;
  assert.equal(checks, 1);
  assert.equal(typeof timeout, "function", "availability must have a timeout");
  timeout();
  await Promise.all([pending, shared]);
  await assert.rejects(first.translate("first", "en", "ru"), /timed out/i);
  await assert.rejects(second.translate("second", "en", "ru"), /timed out/i);
  assert.equal(await first.translate("first", "en", "ru"), "Recovered");
  resolveOld("unavailable");
  await Promise.resolve();
  assert.equal(await t.createManualTranslationPreparation().translate("third", "en", "ru"), "Recovered");
  assert.equal(checks, 2, "late timed-out result must not poison the cache");
});

test("multi-line Japanese input is translated per segment", async () => {
  const calls = [];
  const t = tools({
    translator: {
      async availability() { return "available"; },
      async create() { return { translate: async (text) => { calls.push(text); return `[${text}]`; }, destroy() {} }; }
    }
  });
  const text = "今日はガラポン無理そうだな\n\n前回やった時は260連続白球で135K目で初めて赤球が出るという酷い仕様だったけど";
  const output = await t.translateLocally(text, "ja", "ru");
  assert.deepEqual(calls, [
    "今日はガラポン無理そうだな",
    "前回やった時は260連続白球で135K目で初めて赤球が出るという酷い仕様だったけど"
  ], "each paragraph is translated separately");
  assert.equal(output, "[今日はガラポン無理そうだな]\n[前回やった時は260連続白球で135K目で初めて赤球が出るという酷い仕様だったけど]");
});

test("sentence punctuation splits single-line text for translation", async () => {
  const calls = [];
  const t = tools({
    translator: {
      async availability() { return "available"; },
      async create() { return { translate: async (text) => { calls.push(text); return `[${text}]`; }, destroy() {} }; }
    }
  });
  const output = await t.translateLocally("一文目。二文目。", "ja", "en");
  assert.deepEqual(calls, ["一文目。", "二文目。"]);
  assert.equal(output, "[一文目。] [二文目。]");
  assert.equal(await t.translateLocally("一文だけ", "ja", "en"), "[一文だけ]", "single-sentence input stays whole");
  assert.deepEqual(calls.slice(-1), ["一文だけ"]);
});

test("worker-driven local translation honors a script-compatible hint only in auto mode", async () => {
  const pairs = [];
  const t = tools({
    result: { isReliable: false, languages: [] },
    translator: {
      async availability(pair) { pairs.push(pair); return "available"; },
      async create() { return { translate: async () => "Translated" }; }
    }
  });
  assert.equal(await t.translateLocally("衣装門前仲町", "auto", "en", undefined, "ja"), "Translated");
  assert.equal(pairs[0].sourceLanguage, "ja");
  assert.equal(await t.translateLocally("衣装門前仲町", "zh", "en", undefined, "ja"), "Translated");
  assert.equal(pairs[1].sourceLanguage, "zh");
});
