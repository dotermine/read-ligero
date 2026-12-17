/* Dictionary import Web Worker.
 * { type:'import', file: File, lang } → unpack + parse (zip / tar.xz / tar.gz / tsv) → chunked delete of the old dictionary → chunked bulkPut.
 * Out: { type:'progress', stage, pct } (stages: read, unpack, parse, index, clear, store) · { type:'done', count, format, name } · { type:'error', message }
 */
'use strict';
importScripts('lib/dexie.min.js', 'lib/jszip.min.js', 'lib/fflate.js', 'dictcore.js', 'dbschema.js');
try { importScripts('lib/xz-decompress.min.js'); } catch (e) { /* optional: only .tar.xz needs it */ }
DictCore.setLibs({ fflate: self.fflate, JSZip: self.JSZip, xz: self['xz-decompress'] });

var CHUNK = 8000, DEL = 6000, busy = false;

function post(stage, pct) { self.postMessage({ type: 'progress', stage: stage, pct: Math.max(0, Math.min(99, Math.round(pct))) }); }
function fail(e) { self.postMessage({ type: 'error', message: (e && e.message) ? e.message : String(e) }); }

/** Removes the old dictionary of `lang` in many small transactions (one huge delete froze the import at ~58 %). */
function clearOld(db, lang) {
  var n = 0, total = 0;
  function step() {
    return db.dictEntries.where('lang').equals(lang).limit(DEL).primaryKeys().then(function (keys) {
      if (!keys.length) return null;
      return db.dictEntries.bulkDelete(keys).then(function () {
        n += keys.length; post('clear', 60 + 8 * Math.min(1, n / Math.max(total, n)));
        return step();
      });
    });
  }
  post('clear', 60);
  return db.dictEntries.where('lang').equals(lang).count().then(function (c) { total = c; return step(); })
    .then(function () { return db.dictionaries.where('langCode').equals(lang).delete(); });
}

function run(msg) {
  var db = defineReaderSchema(new Dexie(READER_DB_NAME)), lang = String(msg.lang || '').toLowerCase(), file = msg.file, count = 0, meta, fail0 = null;
  if (!lang) return Promise.reject(new Error('No language selected.'));
  if (!file) return Promise.reject(new Error('No file selected.'));

  post('read', 1);
  return db.open().then(function () { return file.arrayBuffer(); }).then(function (buf) {
    post('unpack', 3);
    return DictCore.parseFile(new Uint8Array(buf), file.name,
      function (f) { post('parse', 22 + f * 33); },
      function (f) { post('unpack', 3 + f * 19); });
  }).then(function (res) {
    meta = res;
    if (!res.entries.length) throw new Error('No dictionary entries were found in this file.');
    post('index', 55);
    var rows = DictCore.buildRows(lang, res.entries, function (f) { post('index', 55 + f * 5); });
    res.entries = null;                                    // release the parsed copy before writing
    count = rows.length;
    return clearOld(db, lang).then(function () {
      var written = 0;
      function next() {
        if (!rows.length) return null;
        var part = rows.splice(Math.max(0, rows.length - CHUNK));   // pop from the end: O(chunk), memory is freed as we go
        return db.dictEntries.bulkPut(part).then(function () {
          written += part.length; part = null;
          post('store', 68 + 31 * Math.min(1, written / count));
          return next();
        });
      }
      return next();
    });
  }).then(function () {
    return db.dictionaries.put({ langCode: lang, source: file.name, name: meta.name || file.name, format: meta.format, count: count, importedAt: Date.now() });
  }).then(function () {
    try { db.close(); } catch (x) {}
    self.postMessage({ type: 'done', count: count, format: meta.format, name: meta.name || file.name });
  }, function (e) {
    try { db.close(); } catch (x) {}
    throw e;
  });
}

self.onmessage = function (ev) {
  var m = ev.data || {};
  if (m.type !== 'import' || busy) return;
  busy = true;
  run(m).catch(fail).then(function () { busy = false; });
};
self.addEventListener('unhandledrejection', function (e) { e.preventDefault(); fail(e.reason); });
self.addEventListener('error', function (e) { fail(e.error || e.message); });
