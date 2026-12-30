import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { CinemaStudio } from '../../script.js';

function stubGlobal(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete globalThis[key];
  });
  Object.defineProperty(globalThis, key, { value, configurable: true });
}

function studio() {
  const button = { classList: { add() {}, remove() {}, toggle() {} } };
  return Object.assign(Object.create(CinemaStudio.prototype), {
    canvas: {}, ctx: { drawImage() {}, setTransform() {}, clearRect() {}, fillText() {} },
    controls: { fontFamily: { value: 'sans-serif' }, fontSize: { value: '22' },
      barHeight: { value: '48' }, paddingX: { value: '32' }, fontColor: {}, strokeColor: {} },
    textInput: { value: '' }, imageInput: {}, canvasWrapper: button, dropZone: button,
    viewActualBtn: button, viewFitBtn: button, canvasViewport: button, stageStatus: {},
    maxCanvasArea: () => 64 * 1024 ** 2, t: key => key, notices: [],
    showToast(message) { this.notices.push(message); },
  });
}

test('long exports respect the side limit even below the area limit', t => {
  stubGlobal(t, 'document', {});
  const app = studio();
  app.originalImage = { width: 320, height: 30 };
  app.textInput.value = 'x\n'.repeat(1400);
  app.render();
  assert.equal(app.canvas.height, 32767);
  assert.equal(app.notices.length, 1);
  app.render();
  assert.equal(app.notices.length, 1);
});

test('seeded canvas fuzz covers tiny stills, extreme aspect ratios, margins and Unicode', t => {
  stubGlobal(t, 'document', {});
  const app = studio();
  let seed = 0x51a9;
  const pick = values => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(seed / 2 ** 32 * values.length)];
  };
  const sizes = [1, 10, 50, 320, 1080, 4096, 16000, 32767, 65535];
  for (let i = 0; i < 2048; i++) {
    const width = pick(sizes), height = pick(sizes), bar = pick([20, 48, 260]);
    const area = pick([12, 64]) * 1024 ** 2;
    const lines = Array.from({ length: pick([0, 1, 2, 9, 33]) }, () => pick(['', ' \t', 'a', '字幕', '🎬', 'مرحبا', 'e\u0301', '\ud800']));
    const count = lines.filter(line => line.trim()).length;
    const logicalHeight = height + Math.max(0, count - 1) * bar;
    const label = 'case ' + i + ', seed ' + seed;
    app.originalImage = { width, height };
    app.maxCanvasArea = () => area;
    app.textInput.value = lines.join('\n');
    app.controls.barHeight.value = String(bar);
    app.controls.paddingX.value = String(pick([0, 32, 120]));
    let filled = 0, slices = 0;
    app.ctx.drawImage = () => slices++;
    app.ctx.fillText = (text, x, y, maxWidth) => {
      if (app.ctx.fillStyle !== '#fff') return;
      assert.ok(maxWidth > 0 && maxWidth <= width, label);
      assert.ok(y > 0 && y < logicalHeight, label);
      filled++;
    };
    app.controls.fontColor.value = '#fff';
    app.render();
    const { width: w, height: h } = app.canvas;
    assert.ok(w >= 1 && h >= 1 && w * h <= area && Math.max(w, h) <= 32767, label);
    if (width * logicalHeight <= area && Math.max(width, logicalHeight) <= 32767) {
      assert.deepEqual([w, h], [width, logicalHeight], label);
    }
    assert.equal(slices, Math.max(1, count), label);
    assert.equal(filled, count, label);
  }
});

test('reset and replacement invalidate pending decodes, invalid files preserve the current still', t => {
  const images = [];
  stubGlobal(t, 'Image', class {
    constructor() { images.push(this); }
    removeAttribute(key) { delete this[key]; }
  });
  const app = studio();
  app.render = () => {};
  const png = new Blob(['test'], { type: 'image/png' });
  app.handleFile(png);
  app.resetImage();
  const finish = (index, width = 640) => {
    const image = images[index];
    Object.assign(image, { width, height: 360 });
    image.onload?.();
  };
  finish(0);
  assert.equal(app.originalImage, null);
  app.handleFile(png);
  app.handleFile(png);
  finish(2);
  finish(1);
  assert.equal(app.originalImage, images[2]);
  app.handleFile(png);
  images[3].onerror();
  app.handleFile(png);
  finish(4, 0);
  app.handleFile(new Blob(['text'], { type: 'text/plain' }));
  app.handleFile({ type: 'image/png', size: 30 * 1024 ** 2 + 1 });
  assert.equal(app.originalImage, images[2]);
  assert.deepEqual(app.notices, [...Array(3).fill('toast_invalid_file'), 'toast_file_too_large']);
});

test('only the latest language choice pushes history, and back preserves the editor', async t => {
  const app = studio();
  const pushes = [];
  stubGlobal(t, 'location', { pathname: '/en/', search: '?utm=1', hash: '#guide' });
  stubGlobal(t, 'history', { pushState: (...args) => pushes.push(args) });
  app.copy = { locale: 'en' };
  app.langSelect = {};
  app.applyLanguage = () => {};
  app.textInput.value = 'draft';
  await Promise.all([app.changeLanguage('ja'), app.changeLanguage('zh')]);
  assert.deepEqual(pushes, [[{ shadowLocaleChosen: true }, '', '/?utm=1#guide']]);
  assert.equal(app.langSelect.value, 'zh');
  await app.changeLanguage();
  assert.equal(app.langSelect.value, 'en');
  assert.equal(pushes.length, 1);
  await app.changeLanguage('ar');
  assert.deepEqual(pushes[1], [null, '', '/ar/?utm=1#guide']);
  assert.equal(app.textInput.value, 'draft');
});

test('manual language switches omit directory refs and preserve query, hash and editor history', async t => {
  const redirect = await readFile(new URL('../../locale-redirect.js', import.meta.url), 'utf8');
  const location = { pathname: '/en/', search: '', hash: '#guide' };
  const state = { keep: { draft: 1 } };
  const pushes = [];
  const history = { state, pushState: (...args) => pushes.push(args) };
  const head = vm.createContext({ URLSearchParams, location, history });
  head.window = head;
  vm.runInContext(redirect, head);
  stubGlobal(t, 'shadowSnapCleanDirectorySearch', head.shadowSnapCleanDirectorySearch);
  stubGlobal(t, 'location', location);
  stubGlobal(t, 'history', history);
  // A query on an existing entry must also be filtered when the editor switches language.
  location.search = '?ref=producthunt&ref=invite-7&invite=abc&utm_campaign=a%20b&msclkid=123&mode=preview';

  const app = studio();
  app.copy = { locale: 'en' };
  app.langSelect = {};
  app.applyLanguage = () => {};
  app.textInput.value = 'draft';
  await app.changeLanguage('zh');
  assert.deepEqual(pushes, [[
    { shadowLocaleChosen: true }, '', '/?ref=invite-7&invite=abc&utm_campaign=a%20b&msclkid=123&mode=preview#guide',
  ]]);
  assert.equal(history.state, state);
  await app.changeLanguage();
  assert.equal(app.langSelect.value, 'en');
  assert.equal(pushes.length, 1);
  assert.equal(app.textInput.value, 'draft');
});

test('mobile export falls back on share errors, bypasses unreliable UAs and respects cancellation', async t => {
  stubGlobal(t, 'window', { matchMedia: () => ({ matches: true }) });
  const nav = { userAgent: 'Mobile' };
  stubGlobal(t, 'navigator', nav);
  const app = studio();
  app.originalImage = {};
  app.ensureSubtitleFont = async () => {};
  const png = new Blob(['png'], { type: 'image/png' });
  app.canvasToBlob = async () => png;
  let overlays = 0;
  let shares = 0;
  app.openSaveOverlay = async blob => { assert.equal(blob, png); overlays++; };
  nav.canShare = () => true;
  nav.share = async () => { shares++; };
  for (const ua of ['Quark', 'UCBrowser', 'UCWEB']) {
    nav.userAgent = ua;
    await app.download();
  }
  assert.deepEqual([shares, overlays], [0, 3]);
  nav.userAgent = 'Mobile';
  await app.download();
  assert.deepEqual([shares, overlays], [1, 3]);
  nav.share = async () => { throw new DOMException('cancel', 'AbortError'); };
  await app.download();
  assert.equal(overlays, 3);
  nav.share = async () => { throw new Error('unavailable'); };
  await app.download();
  assert.equal(overlays, 4);
  nav.canShare = () => { throw new TypeError('file sharing not supported'); };
  await app.download();
  assert.equal(overlays, 5);
});

test('reset while preparing a mobile data URL cannot reopen a discarded image', async () => {
  const app = studio();
  app.originalImage = {};
  app.isWeChatBrowser = () => true;
  app.saveOverlay = { classList: { toggle() {}, remove() { assert.fail('stale preview opened'); } } };
  app.savePreview = {};
  app.saveDownload = {};
  app.readAsDataUrl = async () => 'data:image/png;base64,AA==';
  const pending = app.openSaveOverlay(new Blob(['png'], { type: 'image/png' }));
  app.resetImage();
  await pending;
  assert.equal(app.savePreview.src, undefined);
  assert.equal(app.saveDownload.href, undefined);
});
