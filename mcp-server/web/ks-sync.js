// keyboard-studio: keeps the studio's browser saves (localStorage `kls-layout-<name>`) in step with
// the server's layout store, which is what MCP clients read and write.
// Loaded as a classic script before the app's module, so the app starts with the server's layouts.
(function () {
  'use strict';
  var P = 'kls-layout-';
  var SYNCED = 'ks-synced-names'; // names the server has confirmed, to tell server deletes from unsent local saves
  var ls = window.localStorage;
  var setItem = Storage.prototype.setItem;
  var removeItem = Storage.prototype.removeItem;

  function banner(msg) {
    function show() {
      var d = document.createElement('div');
      d.textContent = msg;
      d.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:99999;max-width:90vw;' +
        'padding:10px 14px;border-radius:8px;background:#7f1d1d;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)';
      d.onclick = function () { d.remove(); };
      document.body.appendChild(d);
      setTimeout(function () { d.remove(); }, 12000);
    }
    if (document.body) show(); else document.addEventListener('DOMContentLoaded', show);
  }
  function synced() { try { return JSON.parse(ls.getItem(SYNCED) || '[]'); } catch (e) { return []; } }
  function setSynced(list) { setItem.call(ls, SYNCED, JSON.stringify(list)); }
  function mark(name, on) {
    var s = synced().filter(function (n) { return n !== name; });
    if (on) s.push(name);
    setSynced(s);
  }
  function push(method, name, body) {
    return fetch('/api/layouts/' + encodeURIComponent(name), {
      method: method, headers: { 'content-type': 'application/json' }, body: body, credentials: 'same-origin', referrerPolicy: 'same-origin',
    }).then(function (r) {
      if (r.ok || (method === 'DELETE' && r.status === 404)) { mark(name, method === 'PUT'); return; }
      return r.json().catch(function () { return {}; }).then(function (j) {
        banner('Saved in this browser, but not on the studio server: ' + name + ' (' + (j.error || r.status) + ')');
      });
    }).catch(function () {
      banner('Saved in this browser, but the studio server could not be reached: ' + name);
    });
  }

  // Pull the server's layouts first (synchronously, so the app sees them on start).
  try {
    var x = new XMLHttpRequest();
    x.open('GET', '/api/layouts', false);
    x.send();
    if (x.status !== 200) throw new Error('HTTP ' + x.status);
    var server = JSON.parse(x.responseText).layouts || [];
    var onServer = {};
    server.forEach(function (l) { onServer[l.name] = true; setItem.call(ls, P + l.name, l.content); });
    var wasSynced = {};
    synced().forEach(function (n) { wasSynced[n] = true; });
    var localOnly = [];
    for (var i = ls.length - 1; i >= 0; i--) {
      var k = ls.key(i);
      if (!k || k.indexOf(P) !== 0) continue;
      var name = k.slice(P.length);
      if (onServer[name]) continue;
      if (wasSynced[name]) removeItem.call(ls, k); // deleted on the server (by an MCP client or another device)
      else localOnly.push(name);
    }
    setSynced(Object.keys(onServer));
    localOnly.forEach(function (n) { push('PUT', n, ls.getItem(P + n)); }); // saved here earlier but never reached the server
  } catch (e) {
    banner('Could not load layouts from the studio server (' + e.message + '). Showing this browser\'s copies.');
  }

  Storage.prototype.setItem = function (k, v) {
    setItem.call(this, k, v);
    if (this === ls && typeof k === 'string' && k.indexOf(P) === 0) push('PUT', k.slice(P.length), String(v));
  };
  Storage.prototype.removeItem = function (k) {
    removeItem.call(this, k);
    if (this === ls && typeof k === 'string' && k.indexOf(P) === 0) push('DELETE', k.slice(P.length));
  };
})();
