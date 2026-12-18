/* global pdfjsLib, ePub, saveBookCover, getBook, getBookFile, getProgress, getSetting, setSetting, Display */
/**
 * Reader engine: PDF (pdf.js + self-built, pixel-aligned text layer), EPUB (epub.js), FB2/TXT.
 * Selection gestures use ONE Pointer-Events state machine for touch, pen and mouse:
 *   double-tap = word · triple-tap = sentence · long-press (or mouse drag) + drag = free multi-word selection.
 * Selection is drawn with the CSS Custom Highlight API (native selection is only a fallback).
 * Vocabulary marks: single words are wrapped in <span class="rt-mark rt-vocab|rt-look">; the saved translation of
 * vocabulary words is drawn above the word through a ::before pseudo-element (so it never pollutes the text content).
 */
const Reader = (() => {
  const $ = id => document.getElementById(id);
  const WORKER = 'lib/pdf.worker.min.js';
  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER;
  // CMaps + standard fonts are shipped locally (and precached by the service worker) so every PDF renders offline
  const PDF_ASSETS = { cMapUrl: 'lib/cmaps/', cMapPacked: true, standardFontDataUrl: 'lib/standard_fonts/' };

  let lpMs = 500, edgePad = 12, padT = 0, mode = 'scroll', cur = null, seq = 0, sel = null, timer = 0, pinchFocal = null, popupOn = false;
  const cb = {}; // select / clear / blank callbacks

  const setLongPressDuration = ms => { lpMs = Math.max(200, Math.min(2000, Number(ms) || 500)); };
  const EDGE = 72;   // px: a tap this close to the top / bottom of the screen belongs to the toolbars, not to the text
    /** Переводит экранные координаты клика (clientX, clientY) в систему координат повёрнутого body */
  function toAppPoint(x, y) {
    const rot = document.documentElement.dataset.cssRotate;
    if (rot === '90') return { x: y, y: window.innerWidth - x };
    if (rot === '270') return { x: window.innerHeight - y, y: x };
    if (rot === '180') return { x: window.innerWidth - x, y: window.innerHeight - y };
    return { x, y };
  }

  const setReadingMode = m => { mode = m === 'page' ? 'page' : 'scroll'; };

  // ===================== Vocabulary marks =====================
  let marks = { vocab: new Map(), looked: new Set() }; // vocab: key -> translation ('' if none); looked: Set of keys
  const markKey = s => String(s || '').toLowerCase().replace(/^['’]+|['’]+$/g, '');
  const setMarks = m => { marks = m || { vocab: new Map(), looked: new Set() }; };

  /** Removes all mark wrappers under `root` and merges the split text nodes back together. */
  function clearMarks(root) {
    const parents = new Set();
    root.querySelectorAll('span.rt-mark').forEach(s => { parents.add(s.parentNode); s.replaceWith(...s.childNodes); });
    parents.forEach(p => { if (p && p.isConnected) p.normalize(); });
  }

  /** Marks one text node (vocabulary / looked-up words). */
  function markNode(doc, node, W) {
    if (!node.isConnected && !node.parentNode) return;
    const hits = []; let m; W.lastIndex = 0;
    while ((m = W.exec(node.data))) {
      const raw = m[0];
      if (CJK.test(raw)) {
        const SG = segFor();
        if (SG) for (const g of SG.segment(raw)) {
          if (!g.isWordLike) continue;
          const kk = markKey(g.segment), iv = marks.vocab.has(kk);
          if (kk && (iv || marks.looked.has(kk))) hits.push([m.index + g.index, m.index + g.index + g.segment.length, iv ? 'vocab' : 'look', iv ? marks.vocab.get(kk) : '']);
        }
        continue;
      }
      const core = raw.replace(/^['’]+|['’]+$/g, ''), k = markKey(core);
      if (!k) continue;
      const inVocab = marks.vocab.has(k);
      if (!inVocab && !marks.looked.has(k)) continue;
      const a = m.index + (raw.length - raw.replace(/^['’]+/, '').length);
      hits.push([a, a + core.length, inVocab ? 'vocab' : 'look', inVocab ? marks.vocab.get(k) : '']);
    }
    for (let i = hits.length - 1; i >= 0; i--) { // reverse: earlier offsets stay valid after each split
      const [a, b, kind, tr] = hits[i], r = doc.createRange(), sp = doc.createElement('span');
      sp.className = 'rt-mark rt-' + kind;
      if (tr) sp.dataset.tr = tr;
      try {
        r.setStart(node, a); r.setEnd(node, b);
        r.surroundContents(sp);
      } catch (e) { try { sp.replaceWith(...sp.childNodes); } catch (x) {} }   // stale/partial range (EPUB re-flow): keep the text intact
    }
  }

  /**
   * (Re)applies marks to every word of `root` that is in the vocabulary or was looked up.
   * Large documents (EPUB chapters, text books) are processed in ~8 ms slices per animation frame so opening a
   * chapter never blocks the main thread; `sync` (small PDF text layers) runs at once. A newer call cancels an older one.
   */
  function applyMarks(root, sync) {
    if (!root) return;
    const gen = root._mg = (root._mg || 0) + 1;
    clearMarks(root);
    if (!marks.vocab.size && !marks.looked.size) return;
    const doc = root.ownerDocument, tw = doc.createTreeWalker(root, 4), nodes = [], W = /[\p{L}\p{M}\p{N}'’]+/gu;
    let n; while ((n = tw.nextNode())) if (n.data.trim()) nodes.push(n);
    let i = 0;
    const step = () => {
      if (root._mg !== gen) return;
      if (i && !root.isConnected) return;               // frame / page was unloaded meanwhile
      const t0 = performance.now();
      while (i < nodes.length && (sync || performance.now() - t0 < 8)) { try { markNode(doc, nodes[i++], W); } catch (e) { /* keep going */ } }
      if (i < nodes.length) requestAnimationFrame(step);
    };
    step();
  }

  /** Re-applies marks to everything currently rendered (call after the vocabulary / lookups changed). */
  function refreshMarks() {
    if (!cur) return;
    clearSel();
    if (cur.rend && cur.rend.getContents) cur.rend.getContents().forEach(ct => { if (ct.document) applyMarks(ct.document.body); });
    document.querySelectorAll('#pdfWrap .pdf-text-layer').forEach(l => applyMarks(l, true));
    const tb = document.querySelector('#textWrap .content');
    if (tb) applyMarks(tb);
  }

  // ===================== Sentence / word parsing =====================
  let lang = ''; const segs = {};
  const segFor = () => {
    if (typeof Intl === 'undefined' || !Intl.Segmenter) return null;
    const k = lang || '-';
    if (!(k in segs)) { try { segs[k] = new Intl.Segmenter(lang || undefined, { granularity: 'word' }); } catch (e) { segs[k] = new Intl.Segmenter(undefined, { granularity: 'word' }); } }
    return segs[k];
  };
  const setLanguage = l => { lang = String(l || '').toLowerCase().replace('_', '-'); };
  const CJK = /[\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/, HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/, KATA = /[\u30A0-\u30FF\u31F0-\u31FF]/, HIRA = /[\u3040-\u309F]/;
  /** Segmenter-less CJK fallback: katakana run · Han bigram · short hiragana run (never the whole paragraph). */
  function cjkBounds(s, k) {
    const c = s[k], run = re => { let a = k, b = k + 1; while (a > 0 && re.test(s[a - 1])) a--; while (b < s.length && re.test(s[b])) b++; return [a, b]; };
    if (KATA.test(c)) return run(KATA);
    if (HAN.test(c)) return k + 1 < s.length && HAN.test(s[k + 1]) ? [k, k + 2] : k > 0 && HAN.test(s[k - 1]) ? [k - 1, k + 1] : [k, k + 1];
    const r = run(HIRA); return [Math.max(r[0], k - 2), Math.min(r[1], k + 3)];
  }
  const ABBR = /^(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|fig|no|vol|inc|ltd|co|cf|al|approx|dept|est)$/i;
  const CLOSER = /["'»”’)\]]/;

  /** Word [start,end) around caret offset `i` in `t`, or null. Windowed so huge text nodes stay fast. */
  function wordBounds(t, i) {
    const lo = Math.max(0, i - 80), s = t.slice(lo, Math.min(t.length, i + 80)), p = i - lo, L = /[\p{L}\p{N}]/u;
    const k = p < s.length && L.test(s[p]) ? p : p > 0 && L.test(s[p - 1]) ? p - 1 : -1;
    if (k < 0) return null;
    const SEG = segFor();
    if (SEG) {
      for (const g of SEG.segment(s)) if (k >= g.index && k < g.index + g.segment.length) return g.isWordLike ? [lo + g.index, lo + g.index + g.segment.length] : null;
      return null;
    }
    if (CJK.test(s[k])) { const r = cjkBounds(s, k); return [lo + r[0], lo + r[1]]; }
    const W = /[\p{L}\p{M}\p{N}'’]/u; let a = k, b = k + 1;
    while (a > 0 && W.test(s[a - 1])) a--;
    while (b < s.length && W.test(s[b])) b++;
    while (a < b && /['’]/.test(s[a])) a++;
    while (b > a && /['’]/.test(s[b - 1])) b--;
    return [lo + a, lo + b];
  }

  /** True if the terminator at t[k] really ends a sentence (skips "3.5", "Dr.", "e.g.", initials, "...", lowercase continuation). */
  function isEnd(t, k) {
    const c = t[k];
    if (/[。！？]/.test(c)) return true;
    if (!/[.!?…]/.test(c) || /[.!?…]/.test(t[k + 1] || '')) return false;
    let j = k + 1;
    while (j < t.length && CLOSER.test(t[j])) j++;
    if (j < t.length && !/\s/.test(t[j])) return false;
    if (c === '.') {
      const m = /([\p{L}.]+)$/u.exec(t.slice(Math.max(0, k - 12), k)), w = m ? m[1] : '';
      if (ABBR.test(w) || /^\p{Lu}$/u.test(w)) return false;
      const n = /^\s*(\p{L})/u.exec(t.slice(j, j + 4));
      if (n && /\p{Ll}/u.test(n[1])) return false;
    }
    return true;
  }

  /** Sentence [start,end) containing index `i` of flat text `t` (closing quotes stay with their sentence). */
  function sentenceBounds(t, i) {
    let a = 0, b = t.length;
    for (let k = Math.min(i, t.length) - 1; k >= 0; k--) if (isEnd(t, k)) { a = k + 1; break; }
    while (a < b && CLOSER.test(t[a])) a++;
    while (a < b && /\s/.test(t[a])) a++;
    for (let k = Math.max(i, a); k < t.length; k++) if (isEnd(t, k)) { b = k + 1; while (b < t.length && CLOSER.test(t[b])) b++; break; }
    return [a, b];
  }

  // ===================== Flat text <-> DOM mapping =====================
  const scopeOf = n => {
    const el = n.nodeType === 1 ? n : n.parentElement;
    return el.closest('.pdf-text-layer,p,li,blockquote,h1,h2,h3,h4,h5,h6,dd,dt,td,pre') || el.ownerDocument.body;
  };

  /**
   * Concatenates all text nodes of `scope` into one string + node map, so a sentence can span
   * several PDF text items / lines. A space is inserted after end-of-line items (hyphenated breaks are glued).
   * A node counts as "end of line" when it is the last text of a [data-eol] span (also when wrapped in a mark span).
   */
  function flatten(scope) {
    const tw = scope.ownerDocument.createTreeWalker(scope, 4); // SHOW_TEXT
    let text = '', eol = false, n; const map = [];
    while ((n = tw.nextNode())) {
      const d = n.data; if (!d) continue;
      if (eol && text && !/\s$/.test(text) && !/^\s/.test(d) && !(/\w-$/.test(text) && /^\p{Ll}/u.test(d))) text += ' ';
      map.push({ n, s: text.length, e: text.length + d.length }); text += d;
      const q = n.parentElement && n.parentElement.closest('[data-eol]');
      eol = !!q && (n === q.lastChild || n.parentElement === q.lastChild);
    }
    return { text, map };
  }
  const idxOf = (f, node, off) => { const m = f.map.find(x => x.n === node); return m ? m.s + off : -1; };

  /** DOM point for flat index `i` (separator gaps snap to the nearest real text). */
  function pointOf(f, i, end) {
    let prev = null;
    for (const x of f.map) {
      if (i < x.s) return end && prev ? { n: prev.n, o: prev.e - prev.s } : { n: x.n, o: 0 };
      if (i < x.e || (end && i === x.e)) return { n: x.n, o: i - x.s };
      prev = x;
    }
    return prev ? { n: prev.n, o: prev.e - prev.s } : null;
  }

  function spanRange(f, a, b) {
    while (a < b && /\s/.test(f.text[a])) a++;
    while (b > a && /\s/.test(f.text[b - 1])) b--;
    const s = pointOf(f, a, false), e = pointOf(f, b, true);
    if (!s || !e || a >= b) return null;
    try {
      const r = f.map[0].n.ownerDocument.createRange(); r.setStart(s.n, s.o); r.setEnd(e.n, e.o); return r;
    } catch (err) { return null; }                      // node was re-rendered / detached: no stale range
  }

  // ===================== Coordinate mapping (viewport point -> text) =====================
  /** Text-node caret at viewport point (x,y) of `doc`; null when the point isn't on a text node. */
  function caretAt(doc, x, y) {
    let n, o;
    if (doc.caretPositionFromPoint) { const p = doc.caretPositionFromPoint(x, y); if (p) { n = p.offsetNode; o = p.offset; } }
    else if (doc.caretRangeFromPoint) { const r = doc.caretRangeFromPoint(x, y); if (r) { n = r.startContainer; o = r.startOffset; } }
    return n && n.nodeType === 3 ? { n, o } : null;
  }
  const hit = (r, x, y, p = 6) => [...r.getClientRects()].some(k => x >= k.left - p && x <= k.right + p && y >= k.top - p && y <= k.bottom + p);

  /** DOM Range for a caret at (x,y) of `doc` (both browser APIs); null when the point hits no text. */
  function caretRange(doc, x, y) {
    try {
      if (doc.caretRangeFromPoint) return doc.caretRangeFromPoint(x, y);
      if (doc.caretPositionFromPoint) {
        const p = doc.caretPositionFromPoint(x, y);
        if (p) { const r = doc.createRange(); r.setStart(p.offsetNode, p.offset); return r; }
      }
    } catch (e) {}
    return null;
  }
  const union = (a, b) => {
    const r = a.cloneRange();
    try {
      if (b.compareBoundaryPoints(0, a) < 0) r.setStart(b.startContainer, b.startOffset); // START_TO_START
      if (b.compareBoundaryPoints(2, a) > 0) r.setEnd(b.endContainer, b.endOffset);       // END_TO_END
    } catch (e) { /* detached node after an EPUB re-flow */ }
    return r;
  };

  /**
   * Range under (x,y). kind 'word' | 'sentence'. Strict mode requires the point to be on the glyphs
   * (prevents "ghost" selections from taps in margins); `loose` (drag) snaps to the nearest caret.
   */
  function pick(doc, x, y, kind, loose) {
    const c = caretAt(doc, x, y); if (!c) return null;
    const wb = wordBounds(c.n.data, c.o), w = doc.createRange();
    try {
      if (!wb) { if (!loose) return null; w.setStart(c.n, Math.min(c.o, c.n.data.length)); w.collapse(true); return w; }
      w.setStart(c.n, Math.min(wb[0], c.n.data.length)); w.setEnd(c.n, Math.min(wb[1], c.n.data.length));
    } catch (e) { return null; }                       // node was replaced by an EPUB re-render
    if (!loose && !hit(w, x, y)) return null;
    if (kind !== 'sentence') return w;
    const f = flatten(scopeOf(c.n)), i = idxOf(f, c.n, wb[0]);
    return (i >= 0 && spanRange(f, ...sentenceBounds(f.text, i))) || w;
  }

  // ===================== Selection state / popup feed =====================
  const wipe = w => { try { w.CSS.highlights.delete('reader-sel'); } catch (e) {} try { w.getSelection().removeAllRanges(); w.document.documentElement.classList.remove('native-sel'); } catch (e) {} };

  function clearSel() {
    clearTimeout(timer);
    if (!sel && !popupOn) return;
    if (sel) { wipe(sel.win); sel = null; }
    popupOn = false;
    if (cb.clear) cb.clear();
  }

  /** Hard reset (book open / close, chapter change): timers, painted highlight, native selection in the page and every EPUB frame, popup. */
  function resetSelection() {
    clearTimeout(timer);
    if (sel) { wipe(sel.win); sel = null; }
    try { window.getSelection().removeAllRanges(); } catch (e) {}
    try { if (cur && cur.rend && cur.rend.getContents) cur.rend.getContents().forEach(ct => { try { wipe(ct.document.defaultView); } catch (e) {} }); } catch (e) {}
    popupOn = false;
    if (cb.clear) cb.clear();
  }

  function paint(r) {
    const w = r.startContainer.ownerDocument.defaultView;
    if (sel && sel.win !== w) wipe(sel.win);
    sel = { r, win: w };
    if (w.CSS && w.CSS.highlights && w.Highlight) w.CSS.highlights.set('reader-sel', new w.Highlight(r));
    else { const s = w.getSelection(); s.removeAllRanges(); s.addRange(r.cloneRange()); w.document.documentElement.classList.add('native-sel'); }
  }

  /** Builds {text, context, rect} for the active selection and hands it to the UI. */
  function emit() {
    if (!sel) return;
    if (!sel.r.startContainer.isConnected || !sel.r.endContainer.isConnected) return clearSel();   // node re-rendered under us
    const r = sel.r, sc = r.startContainer, clean = s => s.replace(/\s+/g, ' ').trim();
    const f = flatten(scopeOf(sc)), a = idxOf(f, sc, r.startOffset), b = idxOf(f, r.endContainer, r.endOffset);
    const text = clean(a >= 0 && b >= a ? f.text.slice(a, b) : r.toString());
    if (!text) return clearSel();
    let ctx = text;
    if (a >= 0) ctx = clean(f.text.slice(sentenceBounds(f.text, a)[0], sentenceBounds(f.text, b >= a ? Math.max(a, b - 1) : a)[1])).slice(0, 600) || text;
    const rs = [...r.getClientRects()].filter(k => k.width > 0 || k.height > 0), fe = sel.win.frameElement, fr = fe ? fe.getBoundingClientRect() : { left: 0, top: 0 };
    if (!rs.length) return clearSel();
    const f0 = rs[0], l0 = rs[rs.length - 1];
    popupOn = true;
    if (cb.select) cb.select({ text, context: ctx, rect: { top: f0.top + fr.top, bottom: l0.bottom + fr.top, left: f0.left + fr.left, x: (f0.left + f0.right) / 2 + fr.left } });
  }
  const emitSoon = ms => { clearTimeout(timer); timer = setTimeout(emit, ms); };

  // ===================== Unified pointer gestures =====================
  /**
   * Attaches the gesture state machine to `root` (main document element or an EPUB iframe body).
   * o.signal: AbortSignal for cleanup · o.onSwipe(dir): optional horizontal swipe (paged EPUB) ·
   * o.scroller(): scroll element panned when the page is dragged with the LEFT MOUSE BUTTON held down
   * (touch panning is native). A word is selected with a double click / long press (hold still, then drag to extend).
   */
  /**
   * touch-action is evaluated in SCREEN space, but the app is CSS-rotated in landscape mode: a swipe that is horizontal for the
   * reader is vertical on the screen. So in rotated mode the swipe-owning (paged) roots allow pan-x, not pan-y — otherwise the
   * browser grabs the gesture and cancels our pointer events (page turns stop working).
   */
  const rotated = () => { const r = document.documentElement.dataset.cssRotate; return r === '90' || r === '270'; };
  const taFor = swipe => (swipe ? (rotated() ? 'pan-x' : 'pan-y') : 'pan-x pan-y');
  const taFns = new Set();
  try { new MutationObserver(() => taFns.forEach(f => f())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-css-rotate'] }); } catch (e) {}
  const trackTA = (el, swipe, signal) => {
    const f = () => { try { el.style.touchAction = taFor(swipe); } catch (e) {} };
    f(); taFns.add(f);
    if (signal) signal.addEventListener('abort', () => taFns.delete(f), { once: true });
  };

  function attach(root, o = {}) {
    const doc = root.ownerDocument, opt = { signal: o.signal };
    const framePos = () => { const fe = doc.defaultView && doc.defaultView.frameElement; return fe ? fe.getBoundingClientRect() : { left: 0, top: 0 }; };
    let g = null, taps = 0, lastT = 0, lx = 0, ly = 0, raf = 0, blankT = 0;
    trackTA(root, !!o.onSwipe, o.signal); // scroll yes; browser pinch / double-tap zoom no (book zoom is handled by attachPinch)

    const end = () => { if (g) { clearTimeout(g.timer); g = null; } };
    const begin = G => { // enter free-selection mode at the press point
      if (g !== G || G.free) return;
      const w = pick(doc, G.x, G.y, 'word');
      if (!w) return;
      G.free = true; G.anchor = w; paint(w);
      try { root.setPointerCapture(G.id); } catch (e) {}
      if (navigator.vibrate) navigator.vibrate(25);
    };
    const extend = (x, y) => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0; if (!g || !g.free) return;
        const f = pick(doc, x, y, 'word', true);
        if (f) paint(union(g.anchor, f));
      });
    };

    if (o.signal) o.signal.addEventListener('abort', () => { end(); clearTimeout(blankT); if (raf) cancelAnimationFrame(raf); raf = 0; g = null; }, { once: true });
    // Block native long-press menus / drag-selection / callouts
    ['contextmenu', 'selectstart', 'dragstart'].forEach(t => root.addEventListener(t, e => e.preventDefault(), opt));
    root.addEventListener('touchmove', e => { if (g && g.free && e.cancelable) e.preventDefault(); }, { passive: false, signal: o.signal });

    root.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button > 0) return;
      end(); clearTimeout(blankT);                       // a new touch cancels a pending single-tap action
      const sc = o.scroller && o.scroller();
      const G = g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now(), type: e.pointerType, free: false, moved: false, sl: sc ? sc.scrollLeft : 0, st: sc ? sc.scrollTop : 0 };
      clearTimeout(timer); // pending popup of a previous tap
      G.timer = setTimeout(() => begin(G), lpMs);
    }, opt);

    root.addEventListener('pointermove', e => {
      if (!g || e.pointerId !== g.id) return;
      if (g.free) { extend(e.clientX, e.clientY); return; }
      const d = Math.hypot(e.clientX - g.x, e.clientY - g.y);
      if (g.type === 'mouse') {
        if (e.buttons !== 1 || d <= 4) return;
        clearTimeout(g.timer); g.moved = true;
        const sc = o.scroller && o.scroller();
        if (sc) { // left button held + drag = pan the page, exactly like a finger
          sc.scrollTop = g.st - (e.clientY - g.y);
          if (!Display.get().bookLocked) sc.scrollLeft = g.sl - (e.clientX - g.x);
          root.style.cursor = 'grabbing';
        }
      } else if (d > 10) { clearTimeout(g.timer); g.moved = true; } // touch/pen: user is scrolling or swiping
    }, opt);

    root.addEventListener('pointerup', e => {
      if (!g || e.pointerId !== g.id) return;
      const G = g; end(); root.style.cursor = '';
      if (G.free) { emitSoon(0); return; }             // long-press / drag selection already painted

      const dx = e.clientX - G.x, dy = e.clientY - G.y;
      if (G.moved || Math.hypot(dx, dy) > 10) {
        if (o.onSwipe && Math.abs(dx) > 50 && Math.abs(dy) < 40 && Date.now() - G.t < 600) o.onSwipe(dx < 0 ? 1 : -1);
        taps = 0; return;
      }

      const now = Date.now();
      const isDouble = now - lastT < 300 && Math.hypot(e.clientX - lx, e.clientY - ly) < 30;
      taps = isDouble ? taps + 1 : 1;
      lastT = now; lx = e.clientX; ly = e.clientY;

      // Single tap on a word that is already known (looked up or saved) opens the action menu at once.
      // Any other single tap dismisses the selection and is reported as a "blank tap" with its screen position
      // (the app uses it to show / hide the toolbars).
      if (taps < 2) {
        const known = e.target && e.target.closest ? e.target.closest('.rt-mark') : null;
        const fp = framePos();
        const appPt = toAppPoint(e.clientX + fp.left, e.clientY + fp.top);
        const appH = (document.documentElement.dataset.cssRotate === '90' || document.documentElement.dataset.cssRotate === '270')
          ? window.innerWidth
          : window.innerHeight;
        const atEdge = appPt.y <= EDGE || appPt.y >= appH - EDGE;

        if (known && !atEdge) {
          const r = pick(doc, e.clientX, e.clientY, 'word');
          if (r) { paint(r); emitSoon(0); return; }
        }
        if (sel) clearSel();
        if (cb.blank) {
          blankT = setTimeout(() => { if (cb.blank && !(o.signal && o.signal.aborted)) cb.blank(appPt); }, 300);
        }
        return;
      }


      // Double tap → word selection + popup. Triple tap → sentence.
      const sent = taps >= 3;
      const r = pick(doc, e.clientX, e.clientY, sent ? 'sentence' : 'word');
      if (sent) taps = 0;
      if (r) { paint(r); emitSoon(0); }                // no debounce now: we already waited for the 2nd tap
      else { taps = 0; if (sel) clearSel(); }
    }, opt);

    root.addEventListener('pointercancel', e => {
      if (!g || e.pointerId !== g.id) return;
      const free = g.free; end(); root.style.cursor = '';
      if (free) emitSoon(0);
    }, opt);
  }

  // ===================== Isolated book zoom: pinch =====================
  /** Main-document coordinates of the pinch midpoint — the anchor the zoom keeps fixed (null outside a pinch). */
  const setPinchFocal = p => { pinchFocal = p; };
  const clearPinchFocal = () => { pinchFocal = null; };

  /**
   * Two-finger pinch on the book scales ONLY the book (Display.bookZoom). Ignored while the view is locked.
   * o.focal(point) receives the pinch midpoint (main-document coordinates) at gesture start and while it moves;
   * the reader anchors the zoom there so the content under the fingers never jumps. o.focalDone() runs after the
   * final commit (the gesture really ended).
   */
  function attachPinch(root, signal, o = {}) {
    let d0 = 0, z0 = 1, on = false;
    const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    /** Touch coordinates of an iframe body are iframe-local: translate the midpoint into main-document coordinates. */
    const absMid = t => {
      const m = { x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 };
      let fe = null;
      try { fe = root.ownerDocument.defaultView.frameElement; } catch (e) {}
      if (!fe) return m;
      const r = fe.getBoundingClientRect();
      return { x: m.x + r.left, y: m.y + r.top };
    };
    root.addEventListener('touchstart', e => {
      if (e.touches.length === 2 && !Display.get().bookLocked) {
        on = true;
        d0 = dist(e.touches) || 1;
        z0 = Display.get().bookZoom;
        clearSel();
        if (o.focal) o.focal(absMid(e.touches));
      }
    }, { passive: true, signal });

    root.addEventListener('touchmove', e => {
      if (!on || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      if (o.focal) o.focal(absMid(e.touches)); // Сначала обновляем точку фокуса!
      Display.set({ bookZoom: z0 * dist(e.touches) / d0 }, { live: true });
    }, { passive: false, signal });

    const end = e => {
      if (on && e.touches.length < 2) {
        on = false;
        Display.set({ bookZoom: Display.get().bookZoom }, { persist: true });
        if (o.focalDone) o.focalDone();
      }
    };

    root.addEventListener('touchend', end, { signal });
    root.addEventListener('touchcancel', end, { signal });
  }

  // ===================== PDF =====================
  const mc = document.createElement('canvas').getContext('2d'), ascents = {};
  /** Ascent/(ascent+descent) of a font family, used to place text-layer spans exactly like pdf.js does. */
  function ascent(fam) {
    if (fam in ascents) return ascents[fam];
    mc.font = '30px ' + fam; const m = mc.measureText(''), a = m.fontBoundingBoxAscent, d = Math.abs(m.fontBoundingBoxDescent);
    return (ascents[fam] = a ? a / (a + d) : 0.8);
  }

  /**
   * Builds the transparent text layer for one page. `vp` is the SAME viewport used to render the canvas, and the
   * layer is a 100%×100% sibling of the canvas, so both share one CSS coordinate space at every zoom / devicePixelRatio.
   * Each span: left/top from viewport∘item transform (with font ascent offset), rotate(angle), scaleX to match glyph width.
   */
  function textLayer(tc, vp) {
    const div = document.createElement('div'), frag = document.createDocumentFragment(), T = pdfjsLib.Util.transform; let last = null;
    div.className = 'pdf-text-layer';
    for (const it of tc.items) {
      if (!it.str) { if (it.hasEOL && last) last.dataset.eol = '1'; continue; }
      const st = tc.styles[it.fontName] || {}, fam = st.fontFamily || 'sans-serif', tx = T(vp.transform, it.transform);
      let ang = Math.atan2(tx[1], tx[0]); if (st.vertical) ang += Math.PI / 2;
      const fh = Math.hypot(tx[2], tx[3]), fa = fh * ascent(fam);
      const left = ang ? tx[4] + fa * Math.sin(ang) : tx[4], top = ang ? tx[5] - fa * Math.cos(ang) : tx[5] - fa;
      const sp = document.createElement('span'); sp.textContent = it.str;
      let tr = ang ? `rotate(${ang}rad)` : '';
      if (!st.vertical && it.width > 0) { mc.font = `${fh}px ${fam}`; const w = mc.measureText(it.str).width; if (w > 0) tr += ` scaleX(${(it.width * vp.scale) / w})`; }
      sp.style.cssText = `left:${left}px;top:${top}px;font-size:${fh}px;font-family:${fam};transform:${tr}`;
      if (it.hasEOL) sp.dataset.eol = '1';
      frag.append(sp); last = sp;
    }
    div.append(frag); return div;
  }

  /** saved.location + saved.frac (or saved.percentage for older records) restore the exact scroll position. */
  async function openPDF(buf, saved, prog, c) {
    if (!window.pdfjsLib) throw new Error('PDF engine is not loaded. Connect once to cache it for offline use.');
    const pdf = await pdfjsLib.getDocument(Object.assign({ data: new Uint8Array(buf.slice(0)) }, PDF_ASSETS)).promise; // copy: pdf.js may transfer the buffer
    if (cur !== c) { pdf.destroy(); return; }
    c.pdf = pdf;
    const p1 = await pdf.getPage(1);
    if (cur !== c) { try { pdf.destroy(); } catch (e) {} return; }
    const wrap = $('pdfWrap'), N = pdf.numPages, base = p1.getViewport({ scale: 1 });
    const sv = saved || {};
    // New records carry { location, frac }; older ones only a percentage, so split it into page + fraction.
    let startPage = 1, startFrac = 0;
    const startFx = sv.fx != null && isFinite(Number(sv.fx)) ? Math.min(1, Math.max(0, Number(sv.fx))) : null;   // horizontal scroll ratio
    if (sv.location != null) {
      startPage = Math.min(N, Math.max(1, Number(sv.location) || 1));
      startFrac = Math.min(1, Math.max(0, Number(sv.frac) || 0));
    } else if (sv.percentage != null) {
      const at = Math.min(1, Math.max(0, Number(sv.percentage) || 0)) * N;
      startPage = Math.min(N, Math.max(1, Math.floor(at) + 1));
      startFrac = Math.min(1, Math.max(0, at - (startPage - 1)));
    }
    let inner = document.createElement('div'); inner.className = 'pdf-inner'; wrap.replaceChildren(inner); // pages live in .pdf-inner (relative box; wide when zoomed)
    let W = 0, cw = 0, raf = 0, zoomBuilt = 0, userMoved = false, settling = true, lastScroll = 0; c.page = startPage; c.frac = startFrac; c.fx = startFx;
    // A real gesture must win over the delayed restore below (a scroll event cannot tell us apart).
    ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(ev =>
      wrap.addEventListener(ev, () => { userMoved = true; settling = false; }, { passive: true, signal: c.ac.signal }));

    /** Re-applies the saved page/fraction exactly (idempotent; never fights a real user gesture). */
    const applyRestore = () => {
      if (cur !== c || userMoved) return;
      const box = inner.children[Math.min(N, Math.max(1, startPage)) - 1];
      if (!box) return;
      wrap.scrollTop = Math.max(0, box.offsetTop + startFrac * box.offsetHeight - wrap.clientHeight * 0.3);
      const mx = wrap.scrollWidth - wrap.clientWidth;
      wrap.scrollLeft = mx > 0 ? (startFx != null ? startFx : 0.5) * mx : 0;      // horizontal position: saved ratio, else centred
      sync();
    };

    const release = el => {
      if (!el._on) return; el._on = false; el._gen++;
      const t = el._task; el._task = null;
      if (t) { try { t.cancel(); } catch (e) {} try { t.promise.catch(() => {}); } catch (e) {} }  // cancelled on purpose: the rejection is always handled
      el.replaceChildren();
    };
    const draw = async el => { // canvas + text layer for one page
      if (el._on) return; el._on = true; const gen = ++el._gen;
      let task = null;
      try {
        const page = await pdf.getPage(+el.dataset.n); if (el._gen !== gen) return;
        const vp = page.getViewport({ scale: (el._cw || cw) / page.getViewport({ scale: 1 }).width });
        let dpr = window.devicePixelRatio || 1;
        // Cap the backing store (zoom × devicePixelRatio can reach hundreds of megapixels = freeze / out-of-memory)
        const px = vp.width * vp.height * dpr * dpr, MAXPX = 14e6, MAXDIM = 8192;
        if (px > MAXPX) dpr *= Math.sqrt(MAXPX / px);
        dpr = Math.min(dpr, MAXDIM / Math.max(vp.width, vp.height));
        el.style.width = vp.width + 'px'; el.style.height = vp.height + 'px';
        const cv = document.createElement('canvas'); cv.width = Math.round(vp.width * dpr); cv.height = Math.round(vp.height * dpr);
        task = el._task = page.render({ canvasContext: cv.getContext('2d'), viewport: vp, transform: [cv.width / vp.width, 0, 0, cv.height / vp.height, 0, 0] });
        const tc = await page.getTextContent();
        if (el._gen !== gen) { try { task.cancel(); } catch (e) {} return; }
        const layer = textLayer(tc, vp);
        applyMarks(layer, true); // vocabulary / lookup highlighting (small: synchronous)
        await task.promise;
        if (el._gen !== gen) return;
        el.append(cv); el.append(layer);          // double buffer: canvas + text layer appear together, never half-painted
      } catch (e) {
        if (el._gen === gen) el._on = false;
        if (!e || e.name !== 'RenderingCancelledException') throw e;   // cancellation = intended during fast scrolling / zooming
      } finally {
        // abandoned mid-flight (page released while getPage/getTextContent was pending): keep the rejection handled
        if (task && el._gen !== gen) { try { task.promise.catch(() => {}); } catch (e) {} }
      }
    };

    const calc = () => { // current page + fraction of it under the 30 % line (exact position)
      const bx = inner.children, top = wrap.scrollTop + wrap.clientHeight * 0.3; let i = 0;
      while (i < bx.length - 1 && bx[i].offsetTop + bx[i].offsetHeight + 12 <= top) i++;
      const b = bx[i], fr = Math.min(1, Math.max(0, (top - b.offsetTop) / (b.offsetHeight || 1)));
      const mx = wrap.scrollWidth - wrap.clientWidth;
      return { percentage: Math.min(1, (i + fr) / N), location: i + 1, frac: fr, fx: mx > 1 ? Math.min(1, Math.max(0, wrap.scrollLeft / mx)) : (c.fx != null ? c.fx : 0.5) };
    };
    // While hidden (tab switch → scrollTop silently resets) or before the saved position is restored, nothing is reported or saved.
    const sync = () => { raf = 0; if (zooming || cur !== c || !wrap.clientHeight || (settling && !userMoved)) return; const p = calc(); c.page = p.location; c.frac = p.frac; c.fx = p.fx; if (prog) prog(p); };
    const known = () => ({ percentage: Math.min(1, ((c.page || 1) - 1 + (c.frac || 0)) / N), location: c.page || 1, frac: c.frac || 0, fx: c.fx != null ? c.fx : 0.5 });
    c.snap = () => ((settling && !userMoved) || !wrap.clientHeight ? known() : calc());
    // Progress panel / bookmark support: page info, page jumps, exact position restore
    c.pageInfo = () => ({ total: N, current: Math.min(N, Math.max(1, c.page || 1)), pct: calc().percentage });
    c.goToProgress = p => {
      var page = 1, frac = 0;
      if (p && p.location != null) {
        page = Math.min(N, Math.max(1, Number(p.location) || 1));
        frac = Math.min(1, Math.max(0, Number(p.frac) || 0));
      } else if (p && p.percentage != null) {
        // Keep the fraction INSIDE the page: rounding to a page start made the scroll thumb jump while dragging.
        var at = Math.min(1, Math.max(0, Number(p.percentage) || 0)) * N;
        page = Math.min(N, Math.max(1, Math.floor(at) + 1));
        frac = Math.min(1, Math.max(0, at - (page - 1)));
      }
      var box = inner.children[page - 1];
      if (box) {
        userMoved = true; settling = false;          // a programmatic jump is an intentional position change
        wrap.scrollTop = Math.max(0, box.offsetTop + frac * (box.offsetHeight || 1) - wrap.clientHeight * 0.3);
        sync();
      }
    };
    c.goToPage = n => c.goToProgress({ location: Math.min(N, Math.max(1, n | 0)), frac: 0 });
    c.goToItem = it => c.goToPage(it.page || 1);
    let zooming = false;

    /**
     * (Re)creates the page boxes for the current width / zoom — DOUBLE BUFFERED: the new page stack is laid out hidden next to
     * the old one, the pages that will be visible are rendered there, and only then the two are swapped in one synchronous step
     * (together with the scroll position). The old pages stay on screen — scaled by the preview transform — until that moment,
     * so nothing is ever cleared or blank during a zoom / rotation / resize.
     * `anchor` (page-relative point under the zoom focus) or `at`/`frac`(+`fx`) decide where the new stack is scrolled to.
     */
    let bgen = 0;
    const build = async (at, frac, anchor, fx) => {
      const my = ++bgen;
      if (c.io) c.io.disconnect();
      const nz = Display.get().bookZoom, nW = wrap.clientWidth, ncw = Math.max(200, Math.min(nW - 2 * Math.max(4, edgePad), 900)) * nz;
      const h = (ncw * base.height) / base.width;
      const nu = document.createElement('div'); nu.className = 'pdf-inner';
      nu.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden';
      const frag = document.createDocumentFragment();
      for (let n = 1; n <= N; n++) {
        const el = document.createElement('div');
        el.className = 'pdf-page'; el.dataset.n = n; el._gen = 0; el._cw = ncw;
        el.style.width = ncw + 'px'; el.style.height = h + 'px';
        frag.append(el);
      }
      nu.append(frag); wrap.append(nu);

      // where the new stack will be scrolled to
      const bx = nu.children[Math.min(N, Math.max(1, at)) - 1];
      const xmax = Math.max(0, nu.offsetWidth - wrap.clientWidth);
      let tTop = 0, tLeft = 0;
      if (anchor) {
        const ab = nu.children[Math.min(N, Math.max(1, anchor.n)) - 1] || bx;
        if (ab) { tTop = ab.offsetTop + anchor.v * ab.offsetHeight - anchor.sy; tLeft = ab.offsetLeft + anchor.u * ab.offsetWidth - anchor.sx; }
      } else if (bx) {
        tTop = bx.offsetTop + (frac || 0) * bx.offsetHeight - wrap.clientHeight * 0.3;
        tLeft = xmax * (fx != null ? fx : 0.5);
      }
      tTop = Math.max(0, tTop); tLeft = Math.min(xmax, Math.max(0, tLeft));

      // render the pages that will be on screen, off-screen, before swapping
      const vh = wrap.clientHeight || 600, from = tTop - vh * 0.5, to = tTop + vh * 1.5, todo = [];
      for (let i = 0; i < nu.children.length && todo.length < 4; i++) {
        const b = nu.children[i];
        if (b.offsetTop + b.offsetHeight >= from && b.offsetTop <= to) todo.push(b);
        else if (b.offsetTop > to) break;
      }
      if (!todo.length && bx) todo.push(bx);
      const saveCw = cw; cw = ncw;
      try {
        await Promise.race([
          Promise.all(todo.map(b => draw(b).catch(e => console.warn('PDF page', b.dataset.n, e)))),
          new Promise(r => setTimeout(r, 1500))
        ]);
      } finally { cw = saveCw; }
      if (cur !== c || my !== bgen) { nu.remove(); return; }       // closed, or a newer build took over

      // swap (one synchronous step: no paint in between)
      const old = inner; zoomBuilt = nz; W = nW; cw = ncw;
      nu.style.cssText = '';
      inner = nu;
      old.remove();
      wrap.scrollTop = tTop; wrap.scrollLeft = tLeft;
      zooming = false;
      [...old.children].forEach(release);
      c.io = new IntersectionObserver(es => es.forEach(en => {
        if (en.isIntersecting) draw(en.target).catch(e => console.warn('PDF page', en.target.dataset.n, e));
        else release(en.target);
      }), { root: wrap, rootMargin: '1500px 0px' });
      [...inner.children].forEach(el => c.io.observe(el));
      sync();
    };


    wrap.addEventListener('scroll', () => {
      lastScroll = Date.now();
      clearSel();
      // During the restore window a browser-initiated scroll (URL bar collapse, late layout, keyboard) snaps
      // back to the saved page instead of overwriting the position with an intermediate (wrong) one.
      if (settling && !userMoved) { requestAnimationFrame(applyRestore); return; }
      if (!raf) raf = requestAnimationFrame(sync);
    }, { passive: true, signal: c.ac.signal });
    // Called (debounced) by the ResizeObserver on #bookStage; also commits a zoom change
    c.relayout = () => {
      if (cur !== c || !wrap.clientHeight) return;
      if (wrap.clientWidth !== W || Display.get().bookZoom !== zoomBuilt) { c.commit(); return; }
      if (!raf && Date.now() - lastScroll > 400 && !(settling && !userMoved) && calc().location !== (c.page || 1)) {   // scrollTop was reset while hidden
        const bx = inner.children[Math.min(N, Math.max(1, c.page || 1)) - 1];
        if (bx) wrap.scrollTop = Math.max(0, bx.offsetTop + (c.frac || 0) * bx.offsetHeight - wrap.clientHeight * 0.3);
      }
    };

    /**
     * Zoom anchor = the pinch midpoint (else the viewport centre) expressed RELATIVE TO THE PAGE under it (page number +
     * fractions u/v of that page's box). Pages are centred with auto margins, so absolute x/y do not scale linearly with
     * zoom — page-relative coordinates do, which is what keeps the page from drifting off-centre.
     */
    const pdfAnchor = () => {
      const wr = wrap.getBoundingClientRect(), kids = inner.children;
      let sx = wrap.clientWidth / 2, sy = wrap.clientHeight / 2;
      if (pinchFocal) { sx = Math.min(Math.max(pinchFocal.x - wr.left, 0), wrap.clientWidth); sy = Math.min(Math.max(pinchFocal.y - wr.top, 0), wrap.clientHeight); }
      const cx = wrap.scrollLeft + sx, cy = wrap.scrollTop + sy;
      let lo = 0, hi = kids.length - 1;                               // last page whose top is above the anchor
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (kids[mid].offsetTop <= cy) lo = mid; else hi = mid - 1; }
      const b = kids[lo];
      return { n: lo + 1, u: (cx - b.offsetLeft) / (b.offsetWidth || 1), v: (cy - b.offsetTop) / (b.offsetHeight || 1), sx, sy, ox: cx, oy: cy };
    };
    // Smooth zoom: while pinching / dragging the slider the already-rendered pages are only scaled with a GPU transform
    // (real time, no canvas work); ~300 ms after the gesture the pages are re-rendered at the final size (sharp text).
    let zoomAnchor = null;
    c.preview = z => {
      if (!zoomAnchor) {
        zooming = true;
        const p = calc(); c.page = p.location; c.frac = p.frac; c.fx = p.fx;
        zoomAnchor = pdfAnchor();                                      // fixed once per gesture
      }
      const f = zoomAnchor;
      inner.style.willChange = 'transform';
      inner.style.transformOrigin = f.ox + 'px ' + f.oy + 'px';
      inner.style.transform = 'scale(' + (z / zoomBuilt) + ')';
    };
    c.commit = () => {
      if (cur !== c) return;
      const a = zoomAnchor || pdfAnchor();
      zoomAnchor = null;
      clearSel();
      build(c.page, c.frac, a, c.fx).catch(console.warn);
    };

    attach(wrap, { signal: c.ac.signal, scroller: () => wrap });
    attachPinch(wrap, c.ac.signal, { focal: setPinchFocal, focalDone: clearPinchFocal });
    await build(c.page, c.frac, null, startFx);
    // Re-apply the saved page after the browser has finished laying out the scroller (rotation / font metrics can
    // otherwise reset scrollTop to 0 before the first paint). Never fights a real user gesture.
    if (startPage > 1 || startFrac > 0) {
      requestAnimationFrame(() => { applyRestore(); c.later(applyRestore, 120); c.later(applyRestore, 400); });
      c.later(() => { applyRestore(); settling = false; sync(); }, 900);
    } else { settling = false; sync(); }
    return N;
  }

  // ===================== EPUB =====================
  /** CSS injected into every EPUB iframe: selection highlight + vocabulary marks. */
  const frameCss = () => {
    const v = k => getComputedStyle(document.documentElement).getPropertyValue(k).trim();
    return `html{-webkit-touch-callout:none}body{margin-left:0!important;margin-right:0!important;padding-left:${edgePad}px!important;padding-right:${edgePad}px!important;box-sizing:border-box!important}body{-webkit-tap-highlight-color:transparent;font-family:${v('--font-family') || 'inherit'}}@media (pointer:coarse){html,body{-webkit-user-select:none;user-select:none}}html:not(.native-sel) ::selection{background:transparent}` +
      `::highlight(reader-sel){background-color:${v('--sel') || 'rgba(26,115,232,.35)'}}` +
      `.rt-mark{border-radius:3px;position:relative}.rt-vocab{background:${v('--mk-vocab')}}.rt-look{background:${v('--mk-look')}}` +
      `.rt-vocab[data-tr]::before{content:attr(data-tr);position:absolute;left:50%;bottom:calc(100% - .18em);transform:translateX(-50%);font-size:${v('--gloss-size') || '.55em'};line-height:1;white-space:nowrap;color:${v('--mk-rt')};font-weight:600;pointer-events:none;max-width:12em;overflow:hidden;text-overflow:ellipsis}` +
      (document.documentElement.classList.contains('no-gloss') ? '.rt-vocab[data-tr]::before{display:none}' : '');
  };

  async function openEPUB(buf, pr, prog, c) {
    const cfi = (pr && pr.cfi) || undefined;
    if (!window.ePub) throw new Error('EPUB engine is not loaded.');
    if (!window.JSZip) throw new Error('JSZip is not loaded (needed by epub.js).');

    const paged = mode === 'page', cs = getComputedStyle(document.documentElement), v = k => cs.getPropertyValue(k).trim(), I = x => [x, true];
    const book = c.epub = ePub(buf.slice(0), { openAs: 'binary' });

    // Fail fast if the archive can't be opened
    await book.ready.catch(e => { throw new Error('EPUB parse failed: ' + (e && e.message ? e.message : e)); });
    if (cur !== c) return;
    let userMoved = false, settling = !!cfi, resolveReady; c.anchor = cfi || null;
    c.domReady = new Promise(r => { resolveReady = r; });
    const touchEv = () => { userMoved = true; settling = false; };
    const emitProg = p => { if (!prog || cur !== c || (settling && !userMoved)) return; prog(p); };

    $('epubWrap').dataset.flow = paged ? 'paged' : 'scrolled';
    const rend = c.rend = book.renderTo($('epubWrap'),
      paged
        ? { width: '100%', height: '100%', flow: 'paginated', spread: 'none' }
        : { width: '100%', height: '100%', flow: 'scrolled', manager: 'continuous', spread: 'none', offset: 300, offsetDelta: 150, afterScrolledTimeout: 60 });   // small window: only the visible chapter ± one neighbour lives in the DOM

    const key = e => { if (e.key === 'ArrowRight') rend.next(); else if (e.key === 'ArrowLeft') rend.prev(); };
    if (paged) document.addEventListener('keydown', key, { signal: c.ac.signal });
    ['pointerdown', 'touchstart', 'wheel'].forEach(ev => $('epubWrap').addEventListener(ev, touchEv, { passive: true, signal: c.ac.signal }));

    rend.themes.default({
      body: {
        color: I(v('--text')), background: I('transparent'),
        'line-height': I(v('--line-height')),
        'text-align': I(v('--text-align')),
        'font-family': I(v('--font-family'))
      }
    });
    const eWrap = $('epubWrap');
    c.epubZoom = Display.get().bookZoom;
    c.applyEpubFont = () => { // book zoom = font scaling of the book only (the app UI is never touched)
      const px = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--font-size')) || 18, z = Display.get().bookZoom;
      c.epubZoom = z; eWrap.style.transform = '';
      const fs = Math.round(px * z * 10) / 10 + 'px';
      if (fs === c._fs) return;                                 // unchanged: no override, no re-flow, no flicker
      c._fs = fs;
      try { rend.themes.override('font-size', fs, true); } catch (e) {}
    };
    c.applyEpubFont();
    /**
     * Rotation / resize: wait (debounced) until the viewport stops changing, re-measure the container, remember the exact
     * reading location, resize the rendition with the measured size and put the same location back. One run at a time;
     * a change that arrives meanwhile triggers exactly one more run afterwards.
     */
    c.rw = eWrap.clientWidth; c.rh = eWrap.clientHeight;
    let rsBusy = false, rsAgain = false;
    c.relayout = async () => {
      if (cur !== c || !c.ready) return;
      if (rsBusy) { rsAgain = true; return; }
      rsBusy = true;
      try {
        let w = eWrap.clientWidth, h = eWrap.clientHeight;
        for (let i = 0; i < 8; i++) {                           // rotation reports its final size late: wait until it is stable
          await new Promise(r => setTimeout(() => requestAnimationFrame(r), 80));
          if (cur !== c) return;
          const w2 = eWrap.clientWidth, h2 = eWrap.clientHeight, same = Math.abs(w2 - w) < 1 && Math.abs(h2 - h) < 1;
          w = w2; h = h2;
          if (same) break;
        }
        if (!w || !h || (Math.abs(w - c.rw) < 1 && Math.abs(h - c.rh) < 90)) return;   // nothing real changed (URL bar etc.)
        let at = null;
        if (settling && !userMoved && c.anchor) at = c.anchor; else { const sn = c.snap(); at = sn && sn.cfi; }
        c.rw = w; c.rh = h;
        clearSel();
        rend.resize(w, h, at || undefined);
        if (at) {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          if (cur === c) await Promise.resolve(rend.display(at)).catch(() => {});
        }
      } catch (e) { console.warn('[epub] resize', e); }
      finally { rsBusy = false; if (rsAgain && cur === c) { rsAgain = false; c.relayout(); } }
    };
    const rsEv = () => c.debounce('rot', () => c.relayout(), 250);
    window.addEventListener('resize', rsEv, { signal: c.ac.signal });
    window.addEventListener('orientationchange', rsEv, { signal: c.ac.signal });
    if (screen.orientation && screen.orientation.addEventListener) screen.orientation.addEventListener('change', rsEv, { signal: c.ac.signal });
    // Smooth zoom: scale the rendered book with a transform while pinching — around the pinch midpoint, so the
    let epubAnchorCfi = null, epubOrigin = null;
    c.preview = z => {
      if (!epubAnchorCfi) {
        const s = c.snap();
        epubAnchorCfi = s && s.cfi; // Запоминаем текущую строчку текста до начала зума
        const r = eWrap.getBoundingClientRect();
        epubOrigin = pinchFocal
          ? Math.round(pinchFocal.x - r.left) + 'px ' + Math.round(pinchFocal.y - r.top) + 'px'
          : '50% 50%';
      }
      eWrap.style.willChange = 'transform';
      eWrap.style.transformOrigin = epubOrigin;
      eWrap.style.transform = 'scale(' + (z / c.epubZoom) + ')';
    };
    c.commit = () => {
      // font override + transform reset happen in ONE task (one paint); the reading line is put back right after
      const before = c._fs;
      c.applyEpubFont();
      eWrap.style.willChange = '';
      epubOrigin = null;
      const target = epubAnchorCfi;
      epubAnchorCfi = null;
      if (target && c._fs !== before) { try { Promise.resolve(rend.display(target)).catch(() => {}); } catch (e) {} }
    };


    /** Character-level CFI of the text at the top of the viewport (scrolled flow); more exact than the paragraph-level start CFI. */
    /** Top of the anchor character's line relative to the container top (px): the exact offset to put back on restore. */
    const rectTop = (rg, fr, cr) => {
      try {
        const r2 = rg.cloneRange(), n = r2.startContainer;
        if (n.nodeType === 3) r2.setEnd(n, Math.min(n.length, r2.startOffset + 1));
        const rc = r2.getClientRects()[0] || r2.getBoundingClientRect();
        return Math.round((rc.top + fr.top - cr.top) * 10) / 10;
      } catch (e) { return 0; }
    };
    const anchorTop = rectTop;
    c._dy = null;
    c.exactCfi = () => {
      c._dy = null;
      if (paged) return null;
      try {
        const cr = rend.manager.container.getBoundingClientRect();
        for (const ct of rend.getContents()) {
          const fe = ct.document.defaultView.frameElement; if (!fe) continue;
          const fr = fe.getBoundingClientRect(), y = cr.top - fr.top + 6;
          if (y < 0 || y > fr.height) continue;
          // Probe several points across the first line: a leading margin / floated image must not defeat the
          // exact anchor (the fallback would only restore a near position, not the exact one).
          const xs = [12, Math.round(fr.width * 0.3), Math.round(fr.width * 0.55), Math.round(fr.width * 0.8)];
          for (const x of xs) {
            const rg = caretRange(ct.document, x, y) || caretRange(ct.document, x, Math.min(fr.height - 4, y + 28));
            if (rg && rg.startContainer && rg.startContainer.nodeType === 3) { c._dy = anchorTop(rg, fr, cr); return ct.cfiFromRange(rg); }
          }
        }
      } catch (e) {}
      return null;
    };
    const cw0 = () => { try { return rend.manager.container.clientWidth; } catch (e) { return 0; } };
    /** Position record: CFI + the pixel offset of its line, valid only for this container width and font size. */
    const posOf = (fallbackCfi, pc) => {
      const cf = c.exactCfi(), o = cf ? { cfi: cf, edy: c._dy, ew: cw0(), efs: c._fs || '' } : { cfi: fallbackCfi, edy: null, ew: null, efs: null };
      if (pc != null && isFinite(pc)) o.percentage = pc;
      return o;
    };
    c.snap = () => {
      if (settling && !userMoved && c.anchor) { const o = { cfi: c.anchor }; if (pr.edy != null) { o.edy = pr.edy; o.ew = pr.ew; o.efs = pr.efs; } return o; }   // saved position not restored yet: never overwrite it
      const l = rend.currentLocation && rend.currentLocation(); const s = l && l.start;
      const o = posOf(s && s.cfi);
      if (!o.cfi) return null;
      try { if (book.locations && book.locations.length()) o.percentage = book.locations.percentageFromCfi(o.cfi); } catch (e) {}
      return o;
    };
    // Progress panel / bookmark support: locations (or percent) based page info + jumps
    c.pageInfo = () => {
      let pct = 0;
      try {
        const l = rend.currentLocation && rend.currentLocation(), s = l && l.start;
        if (s) {
          if (s.percentage != null) pct = s.percentage;
          else if (book.locations && book.locations.length()) pct = book.locations.percentageFromCfi(s.cfi) || 0;
        }
      } catch (e) {}
      const L = book.locations && book.locations.length ? Math.round(book.locations.length()) : 0;
      if (L) return { total: Math.max(1, L), current: Math.max(1, Math.min(L, Math.round(pct * L) + 1)), pct };
      return { total: 100, current: Math.max(1, Math.min(100, Math.round(pct * 100) + 1)), pct, percent: true };  // locations not ready yet
    };
    c.goToProgress = p => {
      c.domReady.then(() => {                 // only once the first chapter DOM is in place
        if (cur !== c) return;
        userMoved = true; settling = false;     // an explicit jump is an intentional position change
        try {
          if (p && p.cfi) Promise.resolve(rend.display(p.cfi)).catch(() => {});
          else if (p && p.percentage != null && book.locations && book.locations.length())
            Promise.resolve(rend.display(book.locations.cfiFromPercentage(Math.min(0.9999, Math.max(0, p.percentage))))).catch(() => {});
          else if (p && p.percentage != null) {
            const ct = rend.manager && rend.manager.container;
            if (ct) ct.scrollTop = p.percentage * Math.max(0, ct.scrollHeight - ct.clientHeight);
          }
        } catch (e) {}
      });
    };
    c.goToPage = n => {
      const t = c.pageInfo();
      c.goToProgress({ percentage: (Math.min(t.total, Math.max(1, n | 0)) - 1) / t.total });
    };
    /** Exact chapter jump: keep the fragment (#section) and, after the section is shown, align it inside the iframe. */
    c.goToItem = it => {
      if (!it || !it.href) return Promise.resolve();
      const href = String(it.href), hashAt = href.indexOf('#'), base = href.split('#')[0];
      const frag = hashAt > -1 ? href.slice(hashAt + 1) : '';
      const scrollFragment = () => {
        if (cur !== c || !frag) return;
        let id = frag; try { id = decodeURIComponent(frag); } catch (e) {}
        for (const ct of rend.getContents()) {
          try {
            const doc = ct.document;
            const el = doc.getElementById(id) || doc.querySelector('[name="' + id.replace(/"/g, '\\"') + '"]');
            if (!el) continue;
            if (paged) { el.scrollIntoView({ block: 'start' }); return; }
            const cont = rend.manager && rend.manager.container;
            if (!cont) { el.scrollIntoView({ block: 'start' }); return; }
            // Exact at any manager DOM nesting: the element's top edge goes 8px below the container's top edge.
            // (iframe-local rects translate 1:1 into main-document coordinates via the frame rect.)
            const cr = cont.getBoundingClientRect(), er = el.getBoundingClientRect();
            const fe = doc.defaultView.frameElement, fr = fe.getBoundingClientRect();
            cont.scrollTop = Math.max(0, cont.scrollTop + (fr.top + er.top - cr.top) - 8);
            return;
          } catch (e) {}
        }
      };
      return Promise.resolve(rend.display(href)).catch(() => rend.display(base)).then(() => {
        if (!frag) return;
        setTimeout(scrollFragment, 30);
        setTimeout(scrollFragment, 250);
        setTimeout(scrollFragment, 600);   // one more retry: heavy sections finish laying out late
      }).catch(() => {});
    };

    rend.hooks.content.register(ct => {
      const d = ct.document, st = d.createElement('style');
      st.id = 'rl-frame-css';
      st.textContent = frameCss();
      d.head.appendChild(st);
      trackTA(d.documentElement, paged, c.ac.signal);
      st.textContent += 'img,svg,video,table{max-width:100%!important}img,svg{height:auto!important}';
      try { d.querySelectorAll('img').forEach(im => { im.loading = 'lazy'; im.decoding = 'async'; }); } catch (e) {}
      try { d.defaultView.getSelection().removeAllRanges(); } catch (e) {}
      ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(ev => d.addEventListener(ev, touchEv, { passive: true, signal: c.ac.signal }));
      applyMarks(d.body);
      attach(d.body, { signal: c.ac.signal, onSwipe: paged ? s => (s > 0 ? rend.next() : rend.prev()) : null, scroller: () => (paged ? null : rend.manager.container) });
      attachPinch(d.body, c.ac.signal, { focal: setPinchFocal, focalDone: clearPinchFocal });
      if (paged) d.addEventListener('keydown', key, { signal: c.ac.signal });
      // Scrolling INSIDE a section fires no 'relocated': save the exact character-level CFI (debounced) so even
      // a hard kill of the app restores the exact line, not just the last section / paragraph boundary.
      d.addEventListener('scroll', () => {
        clearSel();
        if (paged) return;
        c.debounce('scroll', () => {
          const l = rend.currentLocation && rend.currentLocation(), s = l && l.start;
          const pc = s ? (book.locations && book.locations.length() ? book.locations.percentageFromCfi(s.cfi) : s.percentage || 0) : 0;
          emitProg(posOf(s && s.cfi, pc));
        }, 500);
      }, { passive: true, signal: c.ac.signal });
    });

    rend.on('relocated', l => {
      const s = l.start; if (!s) return; clearSel();
      c.debounce('reloc', () => {                      // coalesce bursts: exactCfi() forces layout
        const pc = book.locations && book.locations.length() ? book.locations.percentageFromCfi(s.cfi) : s.percentage || 0;
        emitProg(posOf(s.cfi, pc));
      }, 120);
    });

    // Display the saved position. If the stored CFI fails, fall back to the start.
    try { await rend.display(cfi || undefined); }
    catch (e) { console.warn('[epub] display(cfi) failed, retrying from start', e); c.anchor = null; settling = false; await rend.display(); }
    if (cur !== c) return;
    resolveReady();
    const emitNow = () => {
      try {
        const l = rend.currentLocation && rend.currentLocation(), s = l && l.start;
        if (s) emitProg(posOf(s.cfi, (book.locations && book.locations.length() ? book.locations.percentageFromCfi(s.cfi) : s.percentage) || 0));
      } catch (e) {}
    };
    if (settling && cfi) {
      // The saved line is put back at its exact pixel offset. Fonts / images that finish loading afterwards move text, so the
      // correction is repeated (measure → scrollTop only: cheap, no re-render) until the layout is stable or the user moves.
      const dy0 = !paged && pr.edy != null && isFinite(Number(pr.edy)) && Math.abs((Number(pr.ew) || 0) - cw0()) < 1 && (pr.efs || '') === (c._fs || '') ? Number(pr.edy) : 0;
      const fixDy = () => {
        if (paged || userMoved || cur !== c) return;
        try {
          const cont = rend.manager.container, cr = cont.getBoundingClientRect();
          for (const ct of rend.getContents()) {
            const rg = ct.range(cfi); if (!rg) continue;
            const fe = ct.document.defaultView.frameElement; if (!fe) continue;
            const d = rectTop(rg, fe.getBoundingClientRect(), cr) - dy0;
            if (Math.abs(d) > 0.5) cont.scrollTop += d;
            return;
          }
        } catch (e) {}
      };
      await new Promise(r => requestAnimationFrame(() => r()));
      fixDy();
      try { if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => c.later(fixDy, 30)); } catch (e) {}
      c.later(fixDy, 250); c.later(fixDy, 700); c.later(fixDy, 1300);
      c.later(() => { settling = false; emitNow(); }, 1500);
    } else settling = false;

    // Locations (progress %): cached per book, otherwise generated once in idle time well after the first render.
    const idle = (fn, t) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: t }) : setTimeout(fn, 300));
    c.later(async () => {
      const lk = 'epubLoc:' + c.bookId + ':1600';
      try {
        let saved = null; try { saved = await getSetting(lk, null); } catch (e) {}
        if (cur !== c) return;
        if (saved && typeof saved === 'string') book.locations.load(saved);
        else {
          await new Promise(r => idle(r, 4000));
          if (cur !== c) return;
          await book.locations.generate(1600);
          if (cur !== c) return;
          try { await setSetting(lk, book.locations.save()); } catch (e) {}
        }
        if (cur === c) emitNow();
      } catch (e) {}
    }, 1800);
  }

  // ===================== FB2 / TXT / MD / DOCX =====================
  /** Decodes bytes honoring the XML encoding declaration; falls back utf-8 → windows-1251. */
  function decode(buf) {
    const u = new Uint8Array(buf), m = /encoding=["']([\w-]+)["']/i.exec(new TextDecoder('latin1').decode(u.subarray(0, 200)));
    for (const enc of [m && m[1], 'utf-8']) if (enc) { try { return new TextDecoder(enc, { fatal: true }).decode(u); } catch (e) {} }
    return new TextDecoder('windows-1251').decode(u);
  }

  const escHtml = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /** Minimal, safe inline Markdown: **bold**, *italic*, __bold__, _italic_, `code`. Everything else is plain text. */
  function mdInline(s) {
    const codes = [];
    let t = escHtml(s).replace(/`([^`]+)`/g, (m, c) => { codes.push('<code>' + c + '</code>'); return '\u0000' + (codes.length - 1) + '\u0000'; });
    t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, '$1');                                   // images: alt text only
    t = t.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, a, u) =>
      /^(https?:|mailto:|#)/i.test(u) ? '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + a + '</a>' : a);
    t = t.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    t = t.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
    t = t.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>').replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, '$1<em>$2</em>');
    t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    t = t.replace(/ {2,}\n/g, '<br>').replace(/\n/g, ' ');
    return t.replace(/\u0000(\d+)\u0000/g, (m, i) => codes[i]);
  }

  /**
   * Markdown → semantic HTML: H1–H6 (the table of contents uses them), paragraphs with hard breaks, nested ordered / unordered /
   * task lists, block quotes (recursive), fenced + indented code, horizontal rules, pipe tables, links, bold / italic / code / strike.
   * Everything is built with DOM APIs from escaped text — raw HTML in the source is shown as text, never executed.
   */
  function renderMarkdown(box, text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const el = (tag, html) => { const e = document.createElement(tag); if (html != null) e.innerHTML = html; return e; };
    const isSep = l => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.indexOf('-') > -1;
    const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(x => x.trim());
    const itemRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    let para = [], i = 0;
    const flush = () => { if (para.length) { box.append(el('p', mdInline(para.join('\n')))); para = []; } };

    while (i < lines.length) {
      const raw = lines[i], line = raw.replace(/\t/g, '    ');
      // fenced code
      const fence = /^\s*(```|~~~)\s*([\w+#.-]*)/.exec(line);
      if (fence) {
        flush();
        const pre = el('pre'), code = el('code'); if (fence[2]) code.className = 'language-' + fence[2];
        const buf = []; i++;
        while (i < lines.length && !/^\s*(```|~~~)\s*$/.test(lines[i])) buf.push(lines[i++]);
        i++; code.textContent = buf.join('\n'); pre.append(code); box.append(pre); continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      // ATX heading
      const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (h) { flush(); box.append(el('h' + h[1].length, mdInline(h[2]))); i++; continue; }
      // setext heading
      if (para.length && (/^\s*=+\s*$/.test(line) || /^\s*-{2,}\s*$/.test(line))) {
        const lvl = /^\s*=/.test(line) ? 1 : 2; const t = para.join(' '); para = [];
        box.append(el('h' + lvl, mdInline(t))); i++; continue;
      }
      // horizontal rule
      if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) { flush(); box.append(el('hr')); i++; continue; }
      // block quote (recursive)
      if (/^\s*>/.test(line)) {
        flush(); const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        const bq = el('blockquote'); renderMarkdown(bq, q.join('\n')); box.append(bq); continue;
      }
      // table
      if (line.indexOf('|') > -1 && i + 1 < lines.length && isSep(lines[i + 1])) {
        flush();
        const tbl = el('table'), head = cells(line), al = cells(lines[i + 1]).map(c => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
        const tr0 = el('tr'); head.forEach((c, k) => { const th = el('th', mdInline(c)); if (al[k]) th.style.textAlign = al[k]; tr0.append(th); });
        const thead = el('thead'); thead.append(tr0); tbl.append(thead);
        const tb = el('tbody'); i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') > -1) {
          const tr = el('tr'); cells(lines[i]).forEach((c, k) => { const td = el('td', mdInline(c)); if (al[k]) td.style.textAlign = al[k]; tr.append(td); }); tb.append(tr); i++;
        }
        tbl.append(tb); box.append(tbl); continue;
      }
      // lists (nested by indentation)
      if (itemRe.test(line)) {
        flush();
        const stack = [];                                   // { indent, list, last }
        while (i < lines.length) {
          const l = lines[i].replace(/\t/g, '    '), m = itemRe.exec(l);
          if (!m) {
            if (l.trim() && /^\s{2,}\S/.test(l) && stack.length && stack[stack.length - 1].last) {   // lazy continuation of the item above
              const top = stack[stack.length - 1]; top.last.innerHTML += ' ' + mdInline(l.trim()); i++; continue;
            }
            if (!l.trim() && i + 1 < lines.length && itemRe.test(lines[i + 1].replace(/\t/g, '    '))) { i++; continue; }   // loose list: blank line between items
            break;
          }
          const indent = m[1].length, ordered = /\d/.test(m[2]);
          while (stack.length && indent < stack[stack.length - 1].indent) stack.pop();
          let top = stack[stack.length - 1];
          if (!top || indent > top.indent || top.ordered !== ordered) {
            if (top && indent <= top.indent) { stack.pop(); top = stack[stack.length - 1]; }
            const list = el(ordered ? 'ol' : 'ul');
            if (ordered) { const n = parseInt(m[2], 10); if (n > 1 && !stack.length) list.start = n; }
            if (top && top.last) top.last.append(list); else box.append(list);
            top = { indent, list, last: null, ordered }; stack.push(top);
          }
          const li = el('li'); let body = m[3];
          const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
          if (task) { li.className = 'md-task'; li.innerHTML = '<span class="md-box">' + (task[1] === ' ' ? '☐' : '☑') + '</span> ' + mdInline(task[2]); }
          else li.innerHTML = mdInline(body);
          top.list.append(li); top.last = li; i++;
        }
        continue;
      }
      // indented code block (4 spaces) when not continuing a paragraph
      if (!para.length && /^ {4,}\S/.test(line)) {
        const buf = [];
        while (i < lines.length && (/^ {4,}/.test(lines[i].replace(/\t/g, '    ')) || !lines[i].trim())) buf.push(lines[i++].replace(/\t/g, '    ').replace(/^ {4}/, ''));
        while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
        const pre = el('pre'), code = el('code'); code.textContent = buf.join('\n'); pre.append(code); box.append(pre); continue;
      }
      para.push(line.replace(/^\s+/, '')); i++;
    }
    flush();
    if (!box.children.length) { const p = document.createElement('p'); p.textContent = String(text || '').trim(); box.append(p); }
  }

  const DOCX_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

  /** Collects the readable text of one WordprocessingML paragraph (text, tabs and manual line breaks). */
  function docxParagraphText(p) {
    let out = '';
    const walk = node => {
      for (let i = 0; i < node.childNodes.length; i++) {
        const ch = node.childNodes[i];
        if (ch.nodeType !== 1) continue;
        const ln = ch.localName || ch.nodeName.replace(/^.*:/, '');
        if (ln === 't') out += ch.textContent || '';
        else if (ln === 'tab') out += ' ';
        else if (ln === 'br' || ln === 'cr') out += ' ';
        else if (ln !== 'del' && ln !== 'instrText') walk(ch);
      }
    };
    walk(p);
    return out.replace(/\s+/g, ' ').trim();
  }

  /** WordprocessingML heading level (1–6) of a paragraph, or 0. */
  function docxHeadingLevel(p) {
    let style = '';
    const ps = p.getElementsByTagNameNS(DOCX_NS, 'pStyle');
    if (ps.length) style = ps[0].getAttributeNS(DOCX_NS, 'val') || ps[0].getAttribute('w:val') || '';
    let m = /^heading\s*([1-6])$/i.exec(style) || /^heading([1-6])$/i.exec(style);
    if (m) return Number(m[1]);
    if (/^title$/i.test(style)) return 1;
    if (/^subtitle$/i.test(style)) return 2;
    const ol = p.getElementsByTagNameNS(DOCX_NS, 'outlineLvl');
    if (ol.length) {
      const lv = Number(ol[0].getAttributeNS(DOCX_NS, 'val') || ol[0].getAttribute('w:val'));
      if (lv >= 0 && lv <= 5) return lv + 1;
    }
    return 0;
  }

  /** DOCX (Office Open XML) → readable HTML blocks. JSZip is shipped locally. */
  function renderDocx(box, xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Invalid DOCX document.');
    const body = doc.getElementsByTagNameNS(DOCX_NS, 'body')[0] || doc.documentElement;
    const paras = body.getElementsByTagNameNS(DOCX_NS, 'p');
    for (let i = 0; i < paras.length; i++) {
      const p = paras[i], text = docxParagraphText(p);
      if (!text) continue;
      const h = docxHeadingLevel(p);
      const el = document.createElement(h ? ('h' + Math.min(6, h)) : 'p');
      if (!h && p.getElementsByTagNameNS(DOCX_NS, 'numPr').length) el.className = 'md-li';
      el.textContent = text;
      box.append(el);
    }
    if (!box.children.length) {
      const p = document.createElement('p'); p.textContent = (doc.documentElement.textContent || '').replace(/\s+/g, ' ').trim(); box.append(p);
    }
  }

  async function openDOCX(buf, saved, prog, c) {
    if (!window.JSZip) throw new Error('JSZip is not loaded (needed to open DOCX).');
    const zip = await JSZip.loadAsync(new Uint8Array(buf.slice(0)));
    const file = zip.file('word/document.xml');
    if (!file) throw new Error('Invalid DOCX file (word/document.xml is missing).');
    const box = document.createElement('div'); box.className = 'content';
    renderDocx(box, await file.async('string'));
    return openBlocks(box, 'docx', saved, prog, c);
  }

  async function openText(buf, fmt, saved, prog, c) {
    const box = document.createElement('div'), txt = decode(buf), add = (tag, s) => { s = s.replace(/\s+/g, ' ').trim(); if (s) { const p = document.createElement(tag); p.textContent = s; box.append(p); } };
    box.className = 'content';
    if (fmt === 'fb2') {
      const d = new DOMParser().parseFromString(txt, 'application/xml');
      if (d.querySelector('parsererror')) throw new Error('Invalid FB2 file.');
      d.querySelectorAll('body p, body v, body subtitle, body text-author').forEach(e => add(e.closest('title') ? 'h2' : 'p', e.textContent));
      if (!box.children.length) add('p', d.documentElement.textContent);
    } else if (fmt === 'md' || fmt === 'markdown') renderMarkdown(box, txt);
    else txt.split(/\r?\n+/).forEach(l => add('p', l));
    return openBlocks(box, fmt, saved, prog, c);
  }

  /** Shared text-like renderer: exact paragraph anchor, virtual pages, custom scrollbar, headings as contents. */
  async function openBlocks(box, fmt, saved, prog, c) {
    const wrap = $('textWrap');
    if (!box.children.length && !box.textContent.trim()) throw new Error('The file contains no readable text.');
    wrap.replaceChildren(box);
    applyMarks(box);
    // Exact position = paragraph index + fraction of that paragraph above the top edge. Unlike a plain scroll
    // percentage it survives zoom, font changes and rotation (the text re-flows, the anchor stays).
    const items = box.children;
    const anchorGet = () => {
      let lo = 0, hi = items.length - 1; const top = wrap.scrollTop;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (items[mid].offsetTop <= top) lo = mid; else hi = mid - 1; }
      const it = items[lo];
      return { tp: lo, tf: it && it.offsetHeight ? Math.min(1, Math.max(0, (top - it.offsetTop) / it.offsetHeight)) : 0 };
    };
    const anchorSet = a => { const it = a && items[Math.min(items.length - 1, Math.max(0, a.tp))]; if (it) wrap.scrollTop = it.offsetTop + (a.tf || 0) * it.offsetHeight; };
    const calc = () => {
      const mx = wrap.scrollWidth - wrap.clientWidth, my = wrap.scrollHeight - wrap.clientHeight, vertical = my >= mx;
      const p = { percentage: vertical ? (my > 0 ? wrap.scrollTop / my : 1) : (mx > 0 ? wrap.scrollLeft / mx : 0) };
      if (vertical) Object.assign(p, anchorGet());
      return p;
    };
    let last = null, zA = null, touched = false;
    // FB2 titles, Markdown headings and DOCX headings all act as the table of contents
    c.tocItems = [...items].map((el, i) => {
      const m = /^H([1-6])$/.exec(el.tagName);
      return m ? { title: (el.textContent || '').trim().slice(0, 140) || '—', level: Number(m[1]) - 1, tp: i } : null;
    }).filter(Boolean);
    // Progress panel / bookmark support: virtual screen-pages, exact anchor restore
    c.pageInfo = () => {
      const ch = Math.max(1, wrap.clientHeight), mx = wrap.scrollWidth - wrap.clientWidth, my = wrap.scrollHeight - wrap.clientHeight;
      const total = Math.max(1, Math.ceil(wrap.scrollHeight / ch));
      const current = Math.min(total, Math.floor(wrap.scrollTop / ch) + 1);
      const pct = my >= mx && my > 0 ? wrap.scrollTop / my : (mx > 0 ? wrap.scrollLeft / mx : 1);
      return { total, current, pct };
    };
    c.goToPage = n => { wrap.scrollTop = (Math.max(1, n | 0) - 1) * Math.max(1, wrap.clientHeight); };
    c.goToProgress = p => {
      if (p && p.tp != null) anchorSet({ tp: p.tp, tf: p.tf || 0 });
      else if (p && p.percentage != null) {
        const mx = wrap.scrollWidth - wrap.clientWidth, my = wrap.scrollHeight - wrap.clientHeight;
        if (my >= mx && my > 0) wrap.scrollTop = p.percentage * my;
        else if (mx > 0) wrap.scrollLeft = p.percentage * mx;
      }
    };
    c.goToItem = it => { const el = it && it.tp != null ? items[Math.min(items.length - 1, Math.max(0, it.tp))] : null; if (el) { wrap.scrollTop = el.offsetTop; sync(); } };
    wrap.addEventListener('pointerdown', () => { touched = true; }, { passive: true, signal: c.ac.signal });
    const sync = () => { if (zA || cur !== c || !wrap.clientHeight) return; last = calc(); if (prog) prog(last); };
    c.snap = calc;
    wrap.addEventListener('scroll', () => { clearSel(); sync(); }, { passive: true, signal: c.ac.signal });
    attach(wrap, { signal: c.ac.signal, scroller: () => wrap });
    attachPinch(wrap, c.ac.signal);
    // zoom re-flows the text through a CSS variable (real time); the anchor keeps the same words under the top edge
    c.preview = () => { if (!zA) zA = last || calc(); anchorSet(zA); };
    c.commit = () => { anchorSet(zA || last); zA = null; sync(); };     // `last` = position before the re-flow, also for non-gesture zoom changes
    c.relayout = () => { if (last && last.tp != null) anchorSet(last); };
    const restore = () => { // saved position along whichever axis scrolls (paragraph anchor first, percentage as fallback)
      const mx = wrap.scrollWidth - wrap.clientWidth, my = wrap.scrollHeight - wrap.clientHeight;
      if (saved && saved.tp != null && my >= mx) anchorSet(saved);
      else if (saved && saved.percentage) { if (my >= mx && my > 0) wrap.scrollTop = saved.percentage * my; else if (mx > 0) wrap.scrollLeft = saved.percentage * mx; }
      sync();
    };
    requestAnimationFrame(() => { restore(); if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (cur === c && !touched) restore(); }); });
  }

  // ===================== Live style updates (settings changed while a book is open) =====================
  /**
   * Horizontal edge margin (px) for every format: text / Markdown via --edge-pad, EPUB frames via injected CSS, PDF as the
   * page-width margin. The re-layout is debounced; text keeps its reading line.
   */
  function setEdgePad(px) {
    edgePad = Math.max(0, Math.min(64, Math.round(Number(px)) || 0));
    if (cur && !cur.pdf && !cur.rend && cur.preview) { try { cur.preview(); } catch (e) {} }   // text: remember the reading line first
    document.documentElement.style.setProperty('--edge-pad', edgePad + 'px');
    if (!cur) return;
    clearTimeout(padT);
    padT = setTimeout(() => {
      if (!cur) return;
      if (cur.rend) updateStyles();
      else if (cur.commit) { try { cur.commit(); } catch (e) {} }
    }, 120);
  }

  /** Re-injects the mark / gloss CSS into every EPUB frame and re-applies typography (font size, spacing, alignment). */
  function updateStyles() {
    if (!cur) return;
    if (cur.rend) {
      try {
        const cs = getComputedStyle(document.documentElement), v = k => cs.getPropertyValue(k).trim();
        cur.rend.themes.default({ body: { color: [v('--text'), true], 'line-height': [v('--line-height'), true], 'text-align': [v('--text-align'), true], 'font-family': [v('--font-family'), true] } });
        if (cur.applyEpubFont) cur.applyEpubFont();
        cur.rend.getContents().forEach(ct => { const st = ct.document.getElementById('rl-frame-css'); if (st) st.textContent = frameCss(); });
      } catch (e) {}
    }
  }

  /** Display (zoom / position / lock) changed. Text & PDF follow CSS / the stage resize; EPUB needs its font size updated. */
  let zt = 0;
  function applyDisplay(changed, opts) {
    if (!cur || !changed || !changed.bookZoom) return;
    const c = cur;
    if (opts && opts.live) {
      if (c.preview) c.preview(Display.get().bookZoom);
      // Если это пинч (pinchFocal задан) — не перерисовываем до отпускания пальцев!
      if (!pinchFocal) {
        clearTimeout(zt);
        zt = setTimeout(() => { if (cur === c && c.commit) c.commit(); }, 300);
      }
    } else {
      clearTimeout(zt);
      if (c.commit) c.commit();
    }
  }

  if (typeof Display !== 'undefined') Display.onChange((s, changed, opts) => applyDisplay(changed, opts));

  // ===================== Table of contents =====================
  /** PDF outline (flattened, with page numbers). */
  async function pdfToc(pdf) {
    let outline = null;
    try { outline = await pdf.getOutline(); } catch (e) { outline = null; }
    if (!outline || !outline.length) return [];
    const out = [];
    const walk = async (items, level) => {
      for (const it of items) {
        let page = 0;
        try {
          if (it.dest) {
            const d = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
            if (d && d[0] != null) page = (await pdf.getPageIndex(d[0])) + 1;
          }
        } catch (e) {}
        if (it.title) out.push({ title: it.title, level, page });
        if (it.items && it.items.length) await walk(it.items, level + 1);
      }
    };
    await walk(outline, 0);
    return out;
  }

  /** EPUB navigation (spine TOC, flattened with nesting levels). */
  async function epubToc(book) {
    let nav = null;
    try { nav = await (book.loaded && book.loaded.navigation ? book.loaded.navigation : book.toc); } catch (e) { nav = null; }
    const items = (nav && (Array.isArray(nav) ? nav : nav.toc)) || [];
    const out = [];
    const walk = (arr, level) => arr.forEach(it => {
      if (!it) return;
      if (it.href) out.push({ title: (it.label || '').trim() || '—', href: it.href, level });
      if (it.subitems && it.subitems.length) walk(it.subitems, level + 1);
    });
    walk(items, 0);
    return out;
  }

  /** Chapter list of the open book: [{title, level, page? | href? | tp?}]. Empty array when none. */
  function toc() {
    if (!cur) return Promise.resolve([]);
    if (cur.tocCache) return Promise.resolve(cur.tocCache);
    const p = cur.pdf ? pdfToc(cur.pdf) : (cur.epub ? epubToc(cur.epub) : Promise.resolve(cur.tocItems || []));
    return p.then(items => { cur.tocCache = items || []; return cur.tocCache; })
      .catch(() => { cur.tocCache = []; return cur.tocCache; });
  }

  /** Freshest reading position of the open book (exact scroll anchor / CFI). Used when the book is closed or the app is hidden. */
  function snapshot() { try { return cur && cur.ready && cur.snap ? cur.snap() : null; } catch (e) { return null; } }

  // ===================== Public API =====================
  /**
   * File loader. Loads book + file + progress from IndexedDB, normalises the stored data to an ArrayBuffer,
   * then dispatches by format. Stale opens (user switched book) are dropped; any failure rejects so the UI can show a fallback.
   */
  async function open(id, onProgress, onReady) {
    close();
    const c = cur = { ac: new AbortController(), bookId: Number(id), tm: new Set(), dt: {} }, my = ++seq;
    const guard = (fn) => { try { fn(); } catch (e) { console.warn(e); } };
    c.later = (fn, ms) => { const t = setTimeout(() => { c.tm.delete(t); if (cur === c) guard(fn); }, ms); c.tm.add(t); return t; };
    c.debounce = (k, fn, ms) => { clearTimeout(c.dt[k]); c.dt[k] = setTimeout(() => { if (cur === c) guard(fn); }, ms); };
    const prog = p => { try { if (onProgress && cur === c) onProgress(p); } catch (e) { console.warn(e); } };
    resetSelection();
    try {
      const [book, file, p] = await Promise.all([getBook(id), getBookFile(id), getProgress(id)]);
      if (cur !== c || my !== seq) return;
      if (!book) throw new Error('Book not found.');
      if (!file || !file.data) throw new Error('Book file is missing from storage.');
      let buf = file.data; if (buf instanceof Blob) buf = await buf.arrayBuffer();
      if (cur !== c || my !== seq) return;
      if (!buf.byteLength) throw new Error('Book file is empty.');
      if (onReady) guard(() => onReady(book));
      ['pdfWrap', 'epubWrap', 'textWrap'].forEach(i => { $(i).hidden = true; });
      const pr = p || {}, wrapId = { pdf: 'pdfWrap', epub: 'epubWrap' }[book.format] || 'textWrap';
      $(wrapId).hidden = false;
      // Resizes during loading are ignored (they cascaded into repeated relayouts = freeze); ONE relayout runs afterwards if the size really changed.
      const stage = $('bookStage');
      let sw = 0, sh = 0; const w0 = stage ? stage.clientWidth : 0, h0 = stage ? stage.clientHeight : 0;
      const sched = () => { clearTimeout(c.rt); c.rt = setTimeout(() => { if (cur === c && c.ready && c.relayout) guard(c.relayout); }, 150); };
      if (stage && window.ResizeObserver) {
        c.ro = new ResizeObserver(() => {
          if (!c.ready) return;
          const w = stage.clientWidth, h = stage.clientHeight;
          if (sw && Math.abs(w - sw) < 1 && Math.abs(h - sh) < 90) { sw = w; sh = h; return; }
          sw = w; sh = h; sched();
        });
        c.ro.observe(stage);
      }
      if (book.format === 'pdf') await openPDF(buf, pr, prog, c);
      else if (book.format === 'epub') await openEPUB(buf, pr, prog, c);
      else if (book.format === 'docx') await openDOCX(buf, pr, prog, c);
      else await openText(buf, book.format, pr, prog, c);
      if (cur !== c) return;
      c.ready = true;                                  // from now on snapshot() may be saved (never before the saved position is restored)
      if (stage) { sw = stage.clientWidth; sh = stage.clientHeight; if (Math.abs(sw - w0) >= 1 || Math.abs(sh - h0) >= 90) sched(); }
    } catch (e) {
      if (cur === c) close();                          // free everything a half-opened book holds; the UI shows the error
      throw e;
    }
  }

  function close() {
    resetSelection();
    pinchFocal = null; clearTimeout(zt);
    if (!cur) return;
    const c = cur; cur = null; seq++;
    c.ac.abort();                                      // removes every listener (document, stage, EPUB iframes)
    clearTimeout(c.rt); if (c.ro) c.ro.disconnect();
    if (c.io) c.io.disconnect();
    if (c.tm) c.tm.forEach(clearTimeout);
    if (c.dt) Object.keys(c.dt).forEach(k => clearTimeout(c.dt[k]));
    try { const u = c.epub && c.epub.resources && c.epub.resources.urls; if (u) u.forEach(x => { try { URL.revokeObjectURL(x); } catch (e) {} }); } catch (e) {}
    [() => c.pdf && c.pdf.destroy(), () => c.rend && c.rend.destroy(), () => c.epub && c.epub.destroy()].forEach(f => { try { Promise.resolve(f()).catch(() => {}); } catch (e) {} });
    c.pdf = c.rend = c.epub = c.snap = c.relayout = c.preview = c.commit = null;
    ['pdfWrap', 'epubWrap', 'textWrap'].forEach(i => { const e = $(i); if (e) e.replaceChildren(); });
  }

  // ===================== Covers =====================
  function generateCoverForBook(id, fmt, buf) {
    const f = { epub: epubCover, pdf: pdfCover, fb2: fb2Cover }[fmt];
    return f ? f(id, buf).catch(() => null) : Promise.resolve();
  }

  async function epubCover(id, buf) {
    const book = ePub(buf.slice(0));
    try {
      // Wait until the OPF is parsed — coverUrl() returns undefined before this.
      await book.ready.catch(function () {});
      const url = await book.coverUrl();
      if (!url) return;
      const d = await fetch(url)
        .then(function (r) { return r.blob(); })
        .then(function (b) {
          return new Promise(function (res) {
            const fr = new FileReader();
            fr.onload = function () { res(fr.result); };
            fr.onerror = function () { res(null); };
            fr.readAsDataURL(b);
          });
        })
        .catch(function () { return null; });
      if (/^blob:/.test(url)) { try { URL.revokeObjectURL(url); } catch (e) {} }
      if (d) await saveBookCover(id, d);
    } finally {
      try { book.destroy(); } catch (e) {}
    }
  }

  async function pdfCover(id, buf) {
    if (!window.pdfjsLib) return;
    const pdf = await pdfjsLib.getDocument(Object.assign({ data: new Uint8Array(buf.slice(0)) }, PDF_ASSETS)).promise;
    try {
      const page = await pdf.getPage(1);
      const vp = page.getViewport({ scale: 0.6 });
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(vp.width));
      cv.height = Math.max(1, Math.round(vp.height));
      await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      await saveBookCover(id, cv.toDataURL('image/jpeg', 0.8));
    } finally {
      try { pdf.destroy(); } catch (e) {}
    }
  }

  async function fb2Cover(id, buf) {
    const doc = new DOMParser().parseFromString(decode(buf), 'application/xml');
    const im = doc.querySelector('coverpage image') || doc.querySelector('image');
    if (!im) return;
    const href = (im.getAttribute('l:href') || im.getAttribute('xlink:href') || im.getAttribute('href') || '').replace(/^#/, '');
    const bin = [...doc.querySelectorAll('binary')].find(b => b.getAttribute('id') === href);
    if (bin) await saveBookCover(id, `data:${bin.getAttribute('content-type') || 'image/jpeg'};base64,${(bin.textContent || '').replace(/\s+/g, '')}`);
  }

  return {
    open, close, generateCoverForBook, setLongPressDuration, setReadingMode, setLanguage, resetSelection, setEdgePad,
    setMarks, refreshMarks, markKey, updateStyles, applyDisplay, snapshot,
    toc, pageInfo: () => (cur && cur.pageInfo ? cur.pageInfo() : null),
    goToPage: n => { if (cur && cur.goToPage) cur.goToPage(n); },
    goToItem: it => { if (cur && cur.goToItem) cur.goToItem(it); },
    goToProgress: p => { if (cur && cur.goToProgress) cur.goToProgress(p); },
    relayout: () => { if (cur && cur.relayout) cur.relayout(); },
    getLongPressDuration: () => lpMs,
    onSelection: f => { cb.select = f; }, onClear: f => { cb.clear = f; }, onBlankTap: f => { cb.blank = f; },
    clearSelection: clearSel, hasSelection: () => !!sel, isOpen: () => !!cur, EDGE
  };
})();
