/* wren-keep-message.js — a message that could not be sent is never lost (24 Dec 2026).
 *
 * A room tablet away from the nursery Wi-Fi may not read the children's messages, and a send can be refused for other
 * reasons too (signed out, tablet not trusted, no signal). The words used to stay in the box only until something else was
 * tapped, and the reason was a code in a pop-up that went away.
 *   WrenKeep.bind(textarea, key)   what is typed is kept under key until it is sent; opening the box again brings it back
 *   WrenKeep.sent(key)             it went: forget it
 *   WrenKeep.why(error)            the reason, in words
 *   WrenKeep.say(host, text)       a note that stays on screen ('' takes it away)
 * Kept in this tab only (sessionStorage), under the person who is signed in: the next person on the tablet never sees it. */
(function () {
  if (window.WrenKeep) return;
  function who() { try { var u = (window.Wren && Wren.getUser && Wren.getUser()) || (window.Wren && Wren.user) || JSON.parse(sessionStorage.getItem('wrenUser') || 'null'); return (u && u.id) || 0; } catch (e) { return 0; } }
  function k(key) { return 'wrenKeep:' + who() + ':' + key; }
  function get(key) { try { return sessionStorage.getItem(k(key)) || ''; } catch (e) { return ''; } }
  function put(key, v) { try { if (v && v.trim()) sessionStorage.setItem(k(key), v); else sessionStorage.removeItem(k(key)); } catch (e) { /* full or switched off: the text is still in the box */ } }
  window.WrenKeep = {
    bind: function (ta, key) {
      ta.value = get(key); ta._wrenKeep = key;
      if (ta._wrenKeepOn) return; ta._wrenKeepOn = true;
      ta.addEventListener('input', function () { put(ta._wrenKeep, ta.value); });
    },
    sent: function (key) { put(key, ''); },
    why: function (e) {
      var c = (e && e.error) || '';
      if (c === 'offsite_restricted') return 'This tablet is not on the nursery Wi-Fi, so it cannot open the children’s records.';
      if (c === 'device_required') return 'This tablet is not trusted by Wren any more. Ask the owner to add it again (Roost → Security → Devices).';
      if (e && e.message && !/failed to fetch|networkerror|load failed/i.test(e.message)) return e.message;
      if (!e || e instanceof TypeError || (e && e.message)) return 'There is no connection.';
      return c || 'Something went wrong.';
    },
    say: function (host, text) {
      if (!host) return; var n = host.querySelector('.wren-keep-note');
      if (!text) { if (n) n.remove(); return; }
      if (!n) { n = document.createElement('p'); n.className = 'wren-keep-note'; n.setAttribute('role', 'alert');
        n.style.cssText = 'margin:8px 0;padding:10px 12px;border-radius:10px;border:1px solid var(--c-red);background:var(--c-surface);color:var(--c-text);font-size:.9rem;line-height:1.4'; host.insertBefore(n, host.firstChild); }
      n.textContent = text;
    },
  };
}());
