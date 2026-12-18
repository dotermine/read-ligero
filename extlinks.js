/* ExtLinks — presets for external dictionaries and translators (native apps and web services).
 *
 * Each preset has `urls` per platform: android | ios | desktop | web. Resolution order for the current platform:
 *   urls[platform] → urls.web → unsupported.
 * Placeholders: {word} / {text} (URL-encoded selection), {from} / {to} (ISO 639-1 codes: study language / interface
 * language), {fromName} / {toName} (lower-case English names, e.g. "english", for sites that need them).
 *
 * ANDROID APPS open DIRECTLY when installed:
 *   - Dictionary apps speak the ColorDict intent API. The intent:// link carries a valid `action`
 *     (colordict.intent.action.SEARCH) AND a valid `package`, so Android launches the installed app directly
 *     instead of bouncing to Google Play. S.browser_fallback_url (the app's Play Store page) is used only
 *     when the app is NOT installed.
 *   - Translator apps are launched through intent:// links with `scheme`, `action=android.intent.action.VIEW`
 *     and `package`; the web page is the fallback when the app is missing.
 *   - Apps with a public custom URI scheme (e.g. MDict's mdict://) are opened through that scheme directly.
 *
 * Every preset can be overridden per language in Settings → "Dictionaries & translators" (a non-empty custom
 * template always wins over the preset; "Reset" clears the override back to the preset default).
 */
(function (root) {
  'use strict';

  /**
   * Builds an Android intent:// URL that launches app `pkg` directly.
   * `action` must be a valid Android action string; `web` (optional) is the S.browser_fallback_url
   * used only when the app is not installed (its Play Store page or the equivalent web service).
   */
  function androidIntent(pkg, action, web) {
    return 'intent://search/#Intent;action=' + action + ';package=' + pkg +
      (web ? ';S.browser_fallback_url={@web};end' : ';end');
  }

  /** Translator app: opens the installed app via its https app link (scheme + action + package), web page fallback. */
  function androidApp(pkg, web) {
    var m = /^https:\/\/([^\/?#]+)([^#]*)(#.*)?$/.exec(web);
    // An intent URI cannot carry a #fragment, so only host + path + query go into the intent itself
    // (the app opens; the full URL, fragment included, is kept in the browser fallback).
    var rest = m ? m[2] : '';
    return 'intent://' + (m ? m[1] : '') + rest +
      '#Intent;scheme=https;action=android.intent.action.VIEW' + ';package=' + pkg + ';S.browser_fallback_url={@web};end';
  }

  /** ColorDict search intent (understood by GoldenDict, ColorDict, StarDict readers…). */
  var CD_ACTION = 'colordict.intent.action.SEARCH';
  function colordict(pkg) {
    return 'intent://search/#Intent;action=' + CD_ACTION + ';S.EXTRA_QUERY={word};package=' + pkg +
      ';S.browser_fallback_url={@web};end';
  }

  var G = 'https://translate.google.com/?sl={from}&tl={to}&text={text}&op=translate';
  var Y = 'https://translate.yandex.com/?source_lang={from}&target_lang={to}&text={text}';
  var D = 'https://www.deepl.com/translator#{from}/{to}/{text}';
  var R = 'https://context.reverso.net/translation/{fromName}-{toName}/{text}';
  var M = 'https://www.bing.com/translator?from={from}&to={to}&text={text}';
  var P = 'https://papago.naver.com/?sk={from}&tk={to}&st={text}';

  var PLAY = function (pkg) { return 'https://play.google.com/store/apps/details?id=' + pkg; };

  var TRANSLATORS = [
    // --- native apps (Android intent with scheme + action + package; installed app opens directly,
    //     the web page is only the not-installed fallback) ---
    { id: 'yandex-app',   group: 'app', label: 'Yandex Translate',      urls: { android: androidApp('ru.yandex.translate', Y), web: Y }, web: Y },
    { id: 'google-app',   group: 'app', label: 'Google Translate', copyWord: true, urls: { android: androidApp('com.google.android.apps.translate', G), web: G }, web: G },
    { id: 'deepl-app',    group: 'app', label: 'DeepL',                 urls: { android: androidApp('com.deepl.mobiletranslator', D), web: D }, web: D },
    { id: 'reverso-app',  group: 'app', label: 'Reverso Context',       urls: { android: androidApp('com.softissimo.reverso.context', R), web: R }, web: R },
    { id: 'microsoft-app', group: 'app', label: 'Microsoft Translator', urls: { android: androidApp('com.microsoft.translator', M), web: M }, web: M },
    { id: 'papago-app',   group: 'app', label: 'Papago',                urls: { android: androidApp('com.naver.labs.translator', P), web: P }, web: P },
    // --- web services ---
    { id: 'yandex-web',   group: 'web', label: 'Yandex Translate',      urls: { web: Y } },
    { id: 'google-web',   group: 'web', label: 'Google Translate',      urls: { web: G } },
    { id: 'deepl-web',    group: 'web', label: 'DeepL',                 urls: { web: D } },
    { id: 'reverso-web',  group: 'web', label: 'Reverso Context',       urls: { web: R } },
    { id: 'microsoft-web', group: 'web', label: 'Microsoft Translator', urls: { web: M } },
    { id: 'papago-web',   group: 'web', label: 'Papago',                urls: { web: P } }
  ];

  var DICTIONARIES = [
    // --- native dictionary apps (installed app opens directly via intent action + package) ---
    { id: 'goldendict', group: 'app', label: 'GoldenDict',
      web: PLAY('mobi.goldendict.android'),
      urls: { android: colordict('mobi.goldendict.android'), desktop: 'goldendict://{word}' } },
    { id: 'goldendict-free', group: 'app', label: 'GoldenDict Free',
      web: PLAY('mobi.goldendict.android.free'),
      urls: { android: colordict('mobi.goldendict.android.free'), desktop: 'goldendict://{word}' } },
    { id: 'colordict', group: 'app', label: 'ColorDict',
      web: PLAY('com.socialnmobile.colordict'),
      urls: { android: colordict('com.socialnmobile.colordict') } },
    // generic: resolves to whichever installed app answers the ColorDict API (no package pinned).
    // The intent carries a browser fallback (Wiktionary) so a device WITHOUT such an app still lands on a web
    // dictionary instead of Chrome's "scheme does not have a registered handler" dead end.
    { id: 'stardict', group: 'app', label: 'StarDict / ColorDict API',
      web: 'https://en.wiktionary.org/wiki/{word}',
      urls: { android: 'intent://search/#Intent;action=' + CD_ACTION + ';S.EXTRA_QUERY={word};S.browser_fallback_url={@web};end' } },
    { id: 'mdict', group: 'app', label: 'MDict',
      web: 'https://www.mdict.cn/',
      urls: { android: 'mdict://mdict.cn/search?text={word}', ios: 'mdict://mdict.cn/search?text={word}', desktop: 'mdict://mdict.cn/search?text={word}' } },
    { id: 'reverso-dict', group: 'app', label: 'Reverso Context',
      web: R,
      urls: { android: androidApp('com.softissimo.reverso.context', R), ios: 'https://apps.apple.com/app/reverso-context/id969880581', web: R } },
    { id: 'abbyy-lingvo', group: 'app', label: 'ABBYY Lingvo',
      web: 'https://www.lingvo.ru/',
      urls: { android: 'lingvo://search?word={word}', ios: 'lingvo://search?word={word}', desktop: 'lingvo://{word}', web: 'https://www.lingvo.ru/' } },
    { id: 'pleco', group: 'app', label: 'Pleco',
      web: 'https://www.pleco.com/',
      urls: { android: 'pleco://search?word={word}', ios: 'pleco://search?word={word}', desktop: 'pleco://search?word={word}', web: 'https://www.pleco.com/' } },
    // --- online dictionaries ---
    { id: 'dictcc',        group: 'web', label: 'dict.cc',              urls: { web: 'https://www.dict.cc/?s={word}' } },
    { id: 'cambridge',     group: 'web', label: 'Cambridge Dictionary', urls: { web: 'https://dictionary.cambridge.org/dictionary/english/{word}' } },
    { id: 'wiktionary',    group: 'web', label: 'Wiktionary (English)', urls: { web: 'https://en.wiktionary.org/wiki/{word}' } },
    { id: 'wiktionary-ui', group: 'web', label: 'Wiktionary (interface language)', urls: { web: 'https://{to}.wiktionary.org/wiki/{word}' } },
    { id: 'glosbe',        group: 'web', label: 'Glosbe',               urls: { web: 'https://glosbe.com/{from}/{to}/{word}' } },
    { id: 'linguee',       group: 'web', label: 'Linguee',              urls: { web: 'https://www.linguee.com/{fromName}-{toName}/search?query={word}' } }
  ];

  function platform(ua) {
    ua = ua || (typeof navigator !== 'undefined' ? navigator.userAgent : '');
    if (/android/i.test(ua)) return 'android';
    if (/iphone|ipad|ipod/i.test(ua) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
    return 'desktop';
  }

  function find(list, id) { for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i]; return null; }

  /**
   * cfg: { preset: '<id>' | 'custom' | '', custom: 'url template' } (or a legacy plain string = custom template).
   *      A NON-EMPTY `custom` template always wins over the preset (Settings → Dictionaries & translators).
   * ctx: { word, from, to, nameOf(code) -> English name, platform?, web? }
   *      ctx.web = true forces the standard https:// web page (online services never launch a native intent).
   * → { url } or { error: 'notConfigured' | 'unsupported' }
   */
  function build(kind, cfg, ctx) {
    var list = kind === 'translator' ? TRANSLATORS : DICTIONARIES;
    if (typeof cfg === 'string') cfg = { preset: 'custom', custom: cfg };
    if (!cfg) return { error: 'notConfigured' };
    var tpl, fb = '', copy = '';
    var custom = typeof cfg.custom === 'string' ? cfg.custom.trim() : '';
    var forceWeb = !!(ctx && ctx.web);
    if (custom) {
      tpl = custom;                                  // user-edited template (dictionary management block)
    } else if (cfg.preset && cfg.preset !== 'custom') {
      var p = find(list, cfg.preset);
      if (!p) return { error: 'notConfigured' };
      var pf = ctx.platform || platform();
      tpl = p.urls[pf] || p.urls.web;
      if (!tpl) return { error: 'unsupported' };
      // intent:// only works on Android; an online request (or a non-Android device) always uses the https:// page
      if (tpl && /^intent:/i.test(tpl) && (forceWeb || pf !== 'android')) tpl = p.urls.web || tpl;
      fb = p.web || p.urls.web || '';
      if (p.copyWord && /^intent:/i.test(tpl)) copy = String(ctx.word || '');
    } else {
      return { error: 'notConfigured' };
    }
    var nameOf = ctx.nameOf || function (c) { return c; };
    var enc = encodeURIComponent(ctx.word || '');
    var from = ctx.from || 'auto', to = ctx.to || 'en';
    function fill(s) {
      return s.replace(/\{(word|text)\}/g, enc)
        .replace(/\{from\}/g, encodeURIComponent(from))
        .replace(/\{to\}/g, encodeURIComponent(to))
        .replace(/\{fromName\}/g, encodeURIComponent(String(nameOf(from)).toLowerCase()))
        .replace(/\{toName\}/g, encodeURIComponent(String(nameOf(to)).toLowerCase()));
    }
    // Android intent: the browser fallback URL must be percent-encoded as a whole, after substitution
    var out = fill(tpl.replace('{@web}', fb ? encodeURIComponent(fill(fb)) : ''));
    return { url: out, fallback: fb ? fill(fb) : '', copy: copy };
  }

  var popupWin = null;
  /** Web version in a sized popup (desktop / tablets / free-form windows; phones show it as an in-app tab). One window is reused. */
  function openWeb(url) {
    var sw = window.screen ? (screen.availWidth || 800) : 800, sh = window.screen ? (screen.availHeight || 600) : 600;
    var w = Math.min(520, sw), h = Math.min(Math.round(sh * 0.7), 760);
    var feat = 'popup=yes,width=' + w + ',height=' + h + ',left=' + Math.max(0, sw - w - 12) + ',top=' + Math.max(0, Math.round((sh - h) / 2));
    var win = null;
    try { win = window.open(url, 'rl-external', feat); } catch (e) {}
    if (!win) {                                          // popup blocked: open as a plain new tab through a real click
      try {
        var a = document.createElement('a');
        a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.style.display = 'none';
        document.body.appendChild(a); a.click(); setTimeout(function () { if (a.parentNode) a.parentNode.removeChild(a); }, 1000);
      } catch (e) { window.location.href = url; }
      return;
    }
    popupWin = win;
    try { win.opener = null; win.focus(); } catch (e) {}
  }

  /**
   * Native app (intent:// on Android, custom scheme elsewhere). The browser fallback is NOT left to the browser (it would
   * navigate the reader away): the intent is sent clean, and if the page was not left / blurred within ~1.4 s the app is
   * considered missing and the web version opens in the popup instead. The reader page is never unloaded.
   */
  function openNative(url, fallback) {
    var left = false, done = false;
    var mark = function () { left = true; };
    var onVis = function () { if (document.hidden) left = true; };
    window.addEventListener('blur', mark); window.addEventListener('pagehide', mark); document.addEventListener('visibilitychange', onVis);
    var clean = url.replace(/;S\.browser_fallback_url=[^;]*/i, '');
    setTimeout(function () {
      if (done) return; done = true;
      window.removeEventListener('blur', mark); window.removeEventListener('pagehide', mark); document.removeEventListener('visibilitychange', onVis);
      if (!left && !document.hidden && fallback) openWeb(fallback);
    }, 1400);
    window.location.href = clean;
  }

  /** Opens the URL: https → sized popup; intent: / custom scheme → native app with automatic web fallback. Call from a user gesture. */
  function open(url, fallback, copy) {
    if (copy) { try { navigator.clipboard.writeText(copy).catch(function () {}); } catch (e) {} }   // user gesture is still active here
    if (/^https?:/i.test(url)) openWeb(url);
    else openNative(url, fallback || '');
  }

  /** Effective template of a preset for the current platform (shown in the dictionary management block). */
  function templateOf(presetId, kind) {
    var p = find(kind === 'translator' ? TRANSLATORS : DICTIONARIES, presetId);
    if (!p) return '';
    return p.urls[platform()] || p.urls.web || '';
  }

  var DEFAULT_ONLINE = 'google-web';
  var DEFAULT_APP = { android: 'goldendict', ios: 'mdict', desktop: 'goldendict' };

  /** Presets pre-selected when a study language is added: online = Google Translate, app = platform dictionary app + its URL template. */
  function defaults(plat) {
    plat = plat || platform();
    var app = DEFAULT_APP[plat] || DEFAULT_APP.desktop;
    return {
      online: { preset: DEFAULT_ONLINE, kind: 'translator', custom: '', template: templateOf(DEFAULT_ONLINE, 'translator') },
      app: { preset: app, kind: 'dict', custom: '', template: templateOf(app, 'dict') }
    };
  }

  var api = {
    TRANSLATORS: TRANSLATORS, DICTIONARIES: DICTIONARIES, platform: platform, build: build, open: open, find: find,
    templateOf: templateOf, defaults: defaults, DEFAULT_ONLINE: DEFAULT_ONLINE
  };
  root.ExtLinks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
