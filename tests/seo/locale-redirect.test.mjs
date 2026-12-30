import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { LOCALES, SEO } from '../../seo-content.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = await readFile(path.join(repoRoot, 'locale-redirect.js'), 'utf8');
const ORIGIN = 'https://snap.shadow.wang';
const BROWSER ='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0 Safari/537.36';

// Runs the real classic script in a fresh context. It records every location.replace and location.assign call,
// and every storage or cookie access, so the tests can check what the script does and what it must not touch.
function runScript({ pathname = '/', search = '', hash = '', origin = ORIGIN, referrer = '', userAgent = BROWSER, languages, language, state = null, denyHistory = false } = {}) {
  const replaced = [];
  const replacedStates = [];
  const replacedStateUrls = [];
  const historyStub = {
    state,
    // 复制一份到当前 realm：沙箱里的对象原型不同，deepStrictEqual 会因此判不等。
    replaceState(next, _unused, url) {
      if (denyHistory) throw new Error('History blocked');
      replacedStates.push(JSON.parse(JSON.stringify(next)));
      replacedStateUrls.push(url);
      historyStub.state = next;
    },
  };
  if (denyHistory === 'read') {
    Object.defineProperty(historyStub, 'state', { get() { throw new Error('History read blocked'); } });
  }
  const assigned = [];
  const touched = [];
  const storage = (name) => ({
    getItem() { touched.push(`${name}.getItem`); return null; },
    setItem() { touched.push(`${name}.setItem`); },
    removeItem() { touched.push(`${name}.removeItem`); },
    clear() { touched.push(`${name}.clear`); },
  });
  const document = {
    referrer,
    get cookie() { touched.push('cookie.get'); return ''; },
    set cookie(value) { touched.push(`cookie.set:${value}`); },
  };
  const sandbox = {
    URL,
    URLSearchParams,
    history: historyStub,
    location: { pathname, search, hash, origin, replace: (url) => replaced.push(url), assign: (url) => assigned.push(url) },
    navigator: { userAgent, languages, language },
    document,
    localStorage: storage('localStorage'),
    sessionStorage: storage('sessionStorage'),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { replaced, assigned, touched, replacedStates, replacedStateUrls };
}

test('the redirect script is a classic same-origin file that never touches storage or cookies', () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m, 'classic script, not a module');
  assert.doesNotMatch(source, /localStorage|sessionStorage|document\.cookie/, 'no storage or cookie in the source');
  for (const languages of [['ja'], ['zh-TW'], []]) {
    const { touched } = runScript({ languages, referrer: 'https://www.google.com/' });
    assert.deepEqual(touched, [], `no storage or cookie access for ${languages.join(',') || 'empty list'}`);
  }
});

test('every supported locale has the same home path as the SEO table', () => {
  for (const locale of LOCALES) {
    const { replaced } = runScript({ languages: [locale] });
    assert.deepEqual(replaced, locale === 'zh' ? [] : [SEO[locale].path], locale);
  }
});

test('the redirect maps language tags and skips unsupported values', () => {
  const cases = {
    'zh-Hant': 'zh-hant', 'zh-TW': 'zh-hant', 'zh-HK': 'zh-hant', 'zh-MO': 'zh-hant', 'zh-Hant-TW': 'zh-hant',
    'ZH-TW': 'zh-hant', 'ZH-hant-hk': 'zh-hant',
    zh: 'zh', 'zh-CN': 'zh', 'zh-SG': 'zh', 'zh-Hans': 'zh', 'zh-Hans-HK': 'zh', 'ZH-CN': 'zh',
    'JA': 'ja', 'EN-us': 'en',
    'pt-PT': 'pt', 'fr-CA': 'fr', 'es-419': 'es', 'en-US': 'en', ja: 'ja', 'ja-JP': 'ja', 'ar-EG': 'ar',
    hi: null, th: null, 'sr-Latn': null, '': null, '!!': null,
  };
  for (const [tag, expected] of Object.entries(cases)) {
    const { replaced } = runScript({ languages: [tag, 'de'] });
    assert.deepEqual(replaced, expected === 'zh' ? [] : [SEO[expected ?? 'de'].path], tag);
  }
});

test('the redirect keeps browser order and falls back to English when nothing matches', () => {
  for (const [languages, target] of [
    [['hi', 'ja-JP', 'zh-TW'], '/ja/'], [['zh-TW', 'ja-JP'], '/zh-hant/'],
    [['xx-YY', 'pt-PT'], '/pt/'], [['hi', 'th'], '/en/'], [[], '/en/'],
  ]) assert.deepEqual(runScript({ languages }).replaced, [target]);
});

test('a direct visit to the root moves to the matched locale home and stays for the root language', () => {
  const cases = [
    [['ja-JP'], '/ja/'],
    [['zh-TW'], '/zh-hant/'],
    [['zh-HK'], '/zh-hant/'],
    [['zh-CN'], null],
    [['fr-CA'], '/fr/'],
    [['hi'], '/en/'],
    [['th-TH', 'en-GB'], '/en/'],
    [['th-TH', 'ja-JP'], '/ja/'],
  ];
  for (const [languages, target] of cases) {
    const { replaced, assigned } = runScript({ languages });
    assert.deepEqual(replaced, target ? [target] : [], languages.join(','));
    assert.deepEqual(assigned, [], 'location.replace only, never assign');
  }
});

test('navigator.language is used when navigator.languages is empty', () => {
  assert.deepEqual(runScript({ languages: [], language: 'ja-JP' }).replaced, ['/ja/']);
  assert.deepEqual(runScript({ languages: [] }).replaced, ['/en/']);
});

test('only the bare root redirects, and unrelated query and hash survive the redirect', () => {
  assert.deepEqual(runScript({ pathname: '/en/', languages: ['ja'] }).replaced, []);
  assert.deepEqual(runScript({ pathname: '/ja/', languages: ['en'] }).replaced, []);
  assert.deepEqual(runScript({ pathname: '/', languages: ['ja'], search: '?utm=1', hash: '#faq' }).replaced, ['/ja/?utm=1#faq']);
});

test('direct visits remove each known directory ref on the root and localized pages', () => {
  for (const ref of ['watcha.cn', 'curlship', 'xinquji', 'fazier', 'hackstack', 'launch-list', 'launchbuck', 'launchitx', 'submithunt', 'producthunt']) {
    const visit = runScript({ search: `?ref=${ref}`, hash: '#faq', languages: ['zh-CN'] });
    assert.deepEqual(visit.replaced, []);
    assert.deepEqual(visit.replacedStateUrls, ['/#faq'], ref);
    assert.deepEqual(visit.replacedStates, [null], ref);
  }
  for (const locale of LOCALES.filter(locale => locale !== 'zh')) {
    const pathname = SEO[locale].path;
    const state = { keep: 1 };
    const visit = runScript({ pathname, search: '?ref=fazier', state, languages: ['zh-CN'] });
    assert.deepEqual(visit.replaced, [], locale);
    assert.deepEqual(visit.replacedStateUrls, [pathname], locale);
    assert.deepEqual(visit.replacedStates, [state], locale);
  }
});

test('automatic redirect drops directory refs while preserving the original spelling and order of the other parameters', () => {
  const kept = 'ref=invite-7&ref=Fazier&ref=fazier.com&ref=fazier+&Ref=fazier&?ref=fazier&utm_source=producthunt&gclid=123&mode=a%20b&mode=%2f&flag';
  const visit = runScript({
    languages: ['ja'],
    search: `?ref=fazier&${kept}&%72ef=%70roducthunt`,
    hash: '#faq?ref=xinquji',
  });
  assert.deepEqual(visit.replaced, [`/ja/?${kept}#faq?ref=xinquji`]);
  assert.deepEqual(visit.replacedStateUrls, []);
});

test('history restrictions never interrupt a localized visit or redirect the visitor elsewhere', () => {
  for (const denyHistory of ['write', 'read']) {
    const visit = runScript({ pathname: '/en/', search: '?ref=fazier', denyHistory });
    assert.deepEqual(visit.replaced, []);
    assert.deepEqual(visit.replacedStateUrls, []);
  }
});

test('ordinary URLs and non-home paths incur no history write', () => {
  const cases = [
    { pathname: '/', search: '?utm_source=fazier&invite=abc&ref=partner', languages: ['zh-CN'] },
    { pathname: '/en/', search: '?ref=&utm_medium=cpc&fbclid=123' },
    { pathname: '/en/missing/', search: '?ref=fazier', languages: ['ja'] },
  ];
  for (const options of cases) {
    const visit = runScript(options);
    assert.deepEqual(visit.replacedStateUrls, [], options.pathname);
    assert.deepEqual(visit.replaced, [], options.pathname);
  }
});

// 规格第 5 条（2026-11-02 收窄）：这些 UA 必须判为爬虫，不跳转。
const CRAWLER_AGENTS = [
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  // 规格第 5 条（2026-11-02 扩充）：(^|[^u])bot\b 新覆盖的爬虫。
  'Mozilla/5.0 (compatible; AdsBot-Google; +http://www.google.com/adsbot.html)',
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36 (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)',
  'Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)',
  'Storebot-Google/1.0',
  'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  'TelegramBot (like TwitterBot)',
  // 2026-11-02 扩充后的正例：带版本号的 Google 图片爬虫（不含 bot 的 URL）。
  'Mozilla/5.0 (compatible; Googlebot-Image/1.0)',
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36 (compatible; Google-InspectionTool/1.0)',
  // 正则里其余分支各取一个真实 UA，避免分支被误删后测试仍然通过。
  'Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)',
  'Mozilla/5.0 (compatible; embedly/1.0; +http://support.embedly.com)',
  'Mediapartners-Google',
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/W.X.Y.Z Mobile Safari/537.36 (compatible; GoogleOther)',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36 Edg/116.0.1938.62 BingPreview/1.0b',
];
// 收窄后不能再误判为爬虫：CUBOT 手机名里含 “bot”，Safari Technology Preview 里含 “preview”。
const HUMAN_AGENTS = [
  'Mozilla/5.0 (Linux; Android 9; CUBOT_X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 9; CUBOT P30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 Technology Preview/190',
  // 华为平板的型号以 BOT 开头（BOT-AL00、BOT-LX1、BOT-W09），不应判为爬虫。
  'Mozilla/5.0 (Linux; Android 10; BOT-AL00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 10; BOT-LX1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 11; BOT-W09) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.113 Safari/537.36',
];

test('crawler user agents keep the root page whatever their language list says', () => {
  for (const userAgent of CRAWLER_AGENTS) {
    assert.deepEqual(runScript({ userAgent, languages: ['en-US'] }).replaced, [], userAgent);
    assert.deepEqual(runScript({ userAgent, languages: ['ja'] }).replaced, [], userAgent);
  }
  assert.deepEqual(runScript({ userAgent: 'Mozilla/5.0 (compatible; SomeCrawler/1.0)', languages: ['ja'] }).replaced, []);
});

test('human user agents whose names merely contain bot or preview are not treated as crawlers', () => {
  for (const userAgent of HUMAN_AGENTS) {
    const { replaced } = runScript({ userAgent, languages: ['ja'] });
    assert.deepEqual(replaced, ['/ja/'], userAgent);
  }
});

test('a same-site referrer means the user chose a language in the site, so the root page stays put', () => {
  assert.deepEqual(runScript({ referrer: `${ORIGIN}/en/`, languages: ['ja'] }).replaced, []);
  assert.deepEqual(runScript({ referrer: `${ORIGIN}/`, languages: ['zh-TW'] }).replaced, []);
  assert.deepEqual(runScript({ referrer: `${ORIGIN}/ja/?x=1`, languages: ['zh-TW'] }).replaced, []);
});

test('a same-site visit to the root marks its history entry, and the mark keeps the chosen language on refresh', () => {
  const visit = runScript({ referrer: `${ORIGIN}/ja/`, languages: ['ja'] });
  assert.deepEqual(visit.replaced, [], 'a same-site visit is not redirected');
  assert.deepEqual(visit.replacedStates, [{ shadowLocaleChosen: true }]);
  assert.deepEqual(visit.touched, [], 'the mark is history state, not storage');
  const keeps = runScript({ referrer: `${ORIGIN}/ja/`, languages: ['ja'], state: { keep: 1 } });
  assert.deepEqual(keeps.replacedStates, [{ keep: 1, shadowLocaleChosen: true }], 'existing history state is kept');
  // 刷新：referrer 已不再是站内来源，但历史条目带着标记，浏览器语言不同也不跳。
  const refresh = runScript({ referrer: '', languages: ['ja'], state: { shadowLocaleChosen: true } });
  assert.deepEqual(refresh.replaced, [], 'a marked entry stays on the root after a refresh');
  assert.deepEqual(refresh.replacedStates, [], 'a marked entry is not marked again');
});

test('only a same-site visit to the bare root is marked; direct visits, external referrers, crawlers and other paths are not', () => {
  assert.deepEqual(runScript({ pathname: '/ja/', referrer: `${ORIGIN}/`, languages: ['ja'] }).replacedStates, []);
  assert.deepEqual(runScript({ referrer: '', languages: ['ja'] }).replacedStates, []);
  assert.deepEqual(runScript({ referrer: 'https://www.google.com/', languages: ['ja'] }).replacedStates, []);
  assert.deepEqual(runScript({ userAgent: CRAWLER_AGENTS[0], referrer: `${ORIGIN}/`, languages: ['ja'] }).replacedStates, []);
});

test('root cleanup preserves history state and the existing manual language choice', () => {
  const state = { keep: { draft: 1 } };
  const visit = runScript({ search: '?ref=fazier&ref=invite-7', referrer: `${ORIGIN}/ja/`, languages: ['ja'], state });
  assert.deepEqual(visit.replaced, []);
  assert.deepEqual(visit.replacedStateUrls, ['/?ref=invite-7']);
  assert.deepEqual(visit.replacedStates, [{ ...state, shadowLocaleChosen: true }]);

  const refresh = runScript({
    search: '?ref=fazier', languages: ['ja'], state: { ...state, shadowLocaleChosen: true },
  });
  assert.deepEqual(refresh.replaced, []);
  assert.deepEqual(refresh.replacedStateUrls, ['/']);
  assert.deepEqual(refresh.replacedStates, [{ ...state, shadowLocaleChosen: true }]);
});

test('an external, foreign-scheme, look-alike or missing referrer is treated as a direct visit', () => {
  assert.deepEqual(runScript({ referrer: 'https://www.google.com/', languages: ['ja'] }).replaced, ['/ja/']);
  assert.deepEqual(runScript({ referrer: '', languages: ['ja'] }).replaced, ['/ja/']);
  assert.deepEqual(runScript({ referrer: 'https://snap.shadow.wang.example.com/', languages: ['ja'] }).replaced, ['/ja/']);
  assert.deepEqual(runScript({ referrer: 'http://snap.shadow.wang/en/', languages: ['ja'] }).replaced, ['/ja/']);
  assert.deepEqual(runScript({ referrer: 'not a url', languages: ['ja'] }).replaced, ['/ja/']);
});

test('every localized page loads the redirect script in head before the stylesheet', async () => {
  for (const locale of LOCALES) {
    const html = await readFile(path.join(repoRoot, `${SEO[locale].path.slice(1)}index.html`), 'utf8');
    const script = html.indexOf('<script src="/locale-redirect.js"></script>');
    assert.ok(script > 0, `${locale} loads locale-redirect.js`);
    assert.ok(script < html.indexOf('<link rel="stylesheet" href="/style.css">'), `${locale} script before stylesheet`);
    assert.ok(script < html.indexOf('</head>'), `${locale} script inside head`);
  }
});
