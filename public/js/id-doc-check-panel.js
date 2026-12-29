/* ──────────────────────────────────────────────────────────────────────────────
 * b569 — the ID-document check card. Roost only.
 *
 * Mounted in two places (the Admissions pipeline drawer and the child profile's
 * Documents tab) and written ONCE, because the two buttons on it set a tick the
 * pipeline card reads and start a clock the retention sweep reads — two copies
 * of that would be two chances for the wording and the payload to drift apart.
 *
 * WHAT IT SHOWS, IN THIS ORDER
 *   1. the upload, in a viewer (an <img> or a <iframe> for a PDF)
 *   2. the details to confirm, prefilled FROM WREN — never typed here
 *   3. two buttons: "Seen, and the details match" / "Doesn't match"
 *   4. when the file will be destroyed, or when it was
 *
 * WHY THE VIEWER IS BUILT FROM A BLOB AND NOT AN <img src>
 * /api/person-documents/:id/file needs an Authorization header, so a plain
 * src= is a 401 with a broken-image icon. (Same trap as the child-profile
 * observation photos and the b104 panel's thumbnails.) Fetch → blob → objectURL,
 * and revoke the URL when the panel is re-rendered.
 *
 * Depends on: Wren.api, Wren.toast, Wren.modal (Roost's app shell).
 * NB Wren.modal returns an ELEMENT plus callbacks — it is not a promise.
 * ────────────────────────────────────────────────────────────────────────────── */
(function () {
  'use strict';

  var BLOBS = [];
  function freeBlobs() {
    BLOBS.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
    BLOBS = [];
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmtDate(d) {
    if (!d) return '';
    try { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); }
    catch (e) { return String(d).slice(0, 10); }
  }
  function err(e) { return (e && (e.error || e.message)) || 'Something went wrong.'; }

  /* The same headers the b104 documents panel uses: the file route needs a
     Bearer token, and the device header is what the EY tablets' device gate
     reads. Wren.api cannot be used for a binary — it parses JSON. */
  function authHeaders() {
    var h = { Authorization: 'Bearer ' + ((window.Wren && Wren.getToken && Wren.getToken()) || '') };
    try { var d = localStorage.getItem('wrenDevice'); if (d) h['X-Wren-Device'] = d; } catch (e) {}
    return h;
  }

  /* ── the viewer ───────────────────────────────────────────────────────────
   * Returns a node straight away and fills it when the bytes land, so a slow
   * photo never blocks the two buttons underneath it. */
  function viewer(doc) {
    var box = document.createElement('div');
    box.className = 'idc-view';
    if (!doc.file_url) {
      // The DATE belongs on the footer line, not here as well — the first run of
      // this panel printed "File deleted on 6 Nov — check kept" twice on the same
      // card, once in the viewer and once underneath it.
      box.innerHTML = '<div class="idc-gone">'
        + (doc.file_deleted_at ? 'The file has been deleted. The check below is what we keep.'
                               : 'The file is no longer held.')
        + '</div>';
      return box;
    }
    /* b693 — no thumbnail, no preview. The file stays shut until somebody
       presses "View (logged)", and each press writes a line to the audit log on
       the server before a single byte is sent. */
    box.innerHTML = '<div class="idc-shut"><span>🔒 Stored encrypted. Not shown until you open it.</span>'
      + '<button type="button" class="btn btn-ghost btn-sm idc-viewbtn">View (logged)</button></div>';
    box.querySelector('.idc-viewbtn').addEventListener('click', function () {
      box.innerHTML = '<div class="idc-loading">Opening the file\u2026</div>';
      fetch(doc.file_url, { headers: authHeaders() })
        .then(function (r) { return r.ok ? r.blob() : null; })
        .then(function (blob) {
          if (!blob) { box.innerHTML = '<div class="idc-gone">Could not open the file.</div>'; return; }
          var url = URL.createObjectURL(blob);
          BLOBS.push(url);
          if (/pdf/.test(doc.mime || '')) {
            box.innerHTML = '<iframe class="idc-frame" src="' + url + '" title="Uploaded document"></iframe>';
          } else {
            box.innerHTML = '<img class="idc-img" src="' + url + '" alt="Uploaded document">'
              + '<a class="idc-open" href="' + url + '" target="_blank" rel="noopener">Open full size ↗</a>';
          }
          var n = document.createElement('div');
          n.className = 'idc-logged';
          n.textContent = 'This view was logged with your name and the time.';
          box.appendChild(n);
        })
        .catch(function () { box.innerHTML = '<div class="idc-gone">Could not open the file.</div>'; });
    });
    return box;
  }

  /* ── the details, prefilled from Wren ─────────────────────────────────────
   * Tick boxes, not text boxes. The question is "does the document agree with
   * our record", and a field a manager can type into turns it into "does the
   * record agree with itself" — which is always yes, and means nothing. */
  function detailsHtml(details, category) {
    if (!details) return '<div class="idc-muted">No child record to check against.</div>';
    var parents = details.parents_with_responsibility || [];
    var rows = [
      { k: 'name', label: 'Full name', value: details.full_name || '—' },
      { k: 'dob', label: 'Date of birth', value: details.date_of_birth ? fmtDate(details.date_of_birth) : '—' },
    ];
    /* The parent named on the certificate is only asked about for the birth
       certificate, and only where Wren holds one — an empty row a manager has
       to tick anyway is a box that trains them to tick boxes. */
    if (category === 'id_birth_cert' && parents.length) {
      rows.push({ k: 'parent', label: parents.length > 1 ? 'Parents named' : 'Parent named', value: parents.join(', ') });
    }
    return rows.map(function (r) {
      return '<label class="idc-row">'
        + '<input type="checkbox" class="idc-chk" data-match="' + r.k + '" checked>'
        + '<span class="idc-row-k">' + esc(r.label) + '</span>'
        + '<span class="idc-row-v">' + esc(r.value) + '</span>'
        + '</label>';
    }).join('')
      + (category === 'id_birth_cert' && !parents.length
        ? '<div class="idc-muted">Wren holds no parent with parental responsibility for this child, so there is nothing to check the name against.</div>'
        : '');
  }

  function checkedLine(doc) {
    if (!doc.check_status) return '';
    var d = doc.check_details || {};
    var who = doc.checked_by_name ? esc(doc.checked_by_name) : 'a manager';
    if (doc.check_status === 'checked') {
      var what = [];
      if (d.name_matched) what.push('name');
      if (d.dob_matched) what.push('date of birth');
      if (d.parent_matched) what.push('parent named');
      return '<div class="idc-done ok">✓ Seen by ' + who + ' on ' + fmtDate(doc.checked_at)
        + (what.length ? ' — ' + esc(what.join(', ')) + ' confirmed' : ' — no details ticked')
        + '</div>';
    }
    return '<div class="idc-done bad">⚠ ' + who + ' could not confirm the details on ' + fmtDate(doc.checked_at)
      + (doc.check_reason ? ' — “' + esc(doc.check_reason) + '”' : '')
      + '<br><span class="idc-muted">The family has been asked again (a draft is waiting in Messages).</span></div>';
  }

  function docCard(doc, data, reload) {
    var wrap = document.createElement('div');
    wrap.className = 'idc-card';
    var type = (data.types || []).filter(function (t) { return t.key === doc.category; })[0] || { label: doc.category, icon: '📄' };

    wrap.innerHTML =
      '<div class="idc-head"><span class="idc-ic">' + (type.icon || '📄') + '</span>'
      + '<div><div class="idc-t">' + esc(String(type.label || '').replace(/\s*—\s*for checking$/i, '')) + '</div>'
      + '<div class="idc-sub">Sent ' + fmtDate(doc.uploaded_at)
      + (doc.uploaded_by_kind === 'registration' ? ' with the registration form' : ' from the parents app') + '</div></div></div>'
      + '<div class="idc-slot-view"></div>'
      + checkedLine(doc)
      + '<div class="idc-slot-details"></div>'
      + '<div class="idc-slot-actions"></div>'
      + (doc.deletion_line ? '<div class="idc-retain">⏳ ' + esc(doc.deletion_line) + '</div>' : '');

    wrap.querySelector('.idc-slot-view').appendChild(viewer(doc));

    /* Nothing left to confirm against a file that is gone. The row stays, the
       check stays, and the buttons do not come back — re-ticking a document
       nobody can look at any more would be a tick about nothing. */
    if (!doc.file_on_disk) return wrap;

    wrap.querySelector('.idc-slot-details').innerHTML =
      '<div class="idc-dlabel">' + (doc.check_status ? 'Checked against' : 'Check these against the document') + '</div>'
      + detailsHtml(data.details, doc.category);

    /* b693 — what the document showed, kept on the child's record after the file
       has gone. Asked on the Red Book card; the certificate's reference only
       when Data governance says to record it. */
    var extra = '';
    if (doc.category === 'id_red_book' && data.facts_ready && !doc.check_status) {
      extra += '<div class="idc-dlabel">Immunisations on this page</div><div class="idc-imm">'
        + Object.keys(data.immunisation_choices || {}).map(function (k) {
          return '<label class="idc-pill"><input type="radio" name="idc-imm-' + doc.id + '" value="' + k + '"> '
            + esc(data.immunisation_choices[k]) + '</label>';
        }).join('') + '</div>';
    }
    if (doc.category === 'id_birth_cert' && data.record_cert_ref && !doc.check_status) {
      extra += '<div class="idc-dlabel">Certificate reference</div>'
        + '<input type="text" class="form-control idc-ref" maxlength="60" autocomplete="off" placeholder="As printed on the certificate">';
    }
    if (extra) wrap.querySelector('.idc-slot-details').insertAdjacentHTML('beforeend', extra);

    var actions = wrap.querySelector('.idc-slot-actions');
    actions.innerHTML =
      '<button class="btn btn-primary btn-sm idc-match">✓ Seen, and the details match</button>'
      + '<button class="btn btn-ghost btn-sm idc-mismatch">Doesn’t match…</button>';

    function matched() {
      var out = {};
      wrap.querySelectorAll('.idc-chk').forEach(function (c) { out[c.getAttribute('data-match')] = c.checked; });
      return out;
    }

    actions.querySelector('.idc-match').addEventListener('click', function (b) {
      var btn = b.currentTarget || b.target;
      var m = matched();
      if (!m.name || !m.dob) {
        /* Confirming "seen and the details match" with a detail unticked is a
           contradiction, and the useful thing to offer is the other button. */
        Wren.toast('Untick nothing, or use "Doesn’t match" — a detail you have unticked is a mismatch.', 'warning');
        return;
      }
      var body = { outcome: 'match', matched: m };
      if (doc.category === 'id_red_book' && data.facts_ready) {
        var pick = wrap.querySelector('input[name="idc-imm-' + doc.id + '"]:checked');
        if (!pick) { Wren.toast('Choose what the immunisation page shows first.', 'warning'); return; }
        body.immunisations = pick.value;
      }
      var refEl = wrap.querySelector('.idc-ref');
      if (refEl && refEl.value.trim()) body.cert_ref = refEl.value.trim();
      btn.disabled = true;
      Wren.api('/api/person-documents/' + doc.id + '/id-check', { method: 'POST', body: body })
        .then(function (r) {
          Wren.toast('Recorded — ' + (r.deletion_line || 'the file will be deleted shortly') + '.', 'success');
          reload();
        })
        .catch(function (e) { Wren.toast(err(e), 'error'); btn.disabled = false; });
    });

    actions.querySelector('.idc-mismatch').addEventListener('click', function () {
      Wren.modal('Ask the family to send it again', ''
        + '<div style="display:grid;gap:10px">'
        + '<div style="font-size:.84rem;color:var(--c-muted)">What should they know? This goes into a message the '
        + 'family will read — keep it short and plain.</div>'
        + '<textarea class="form-control" id="idc-reason" rows="3" placeholder="e.g. The page you sent does not show the date of birth."></textarea>'
        + '<div style="font-size:.8rem;color:var(--c-muted)">Wren saves this as a <b>draft</b> in Messages. Nothing is sent '
        + 'to the family until you open it and press Send.</div>'
        + '</div>',
        [
          { label: 'Cancel', class: 'btn-ghost' },
          { label: 'Save the draft', class: 'btn-primary', close: false, action: function () {
            var reason = (document.getElementById('idc-reason') || {}).value || '';
            if (!reason.trim()) { Wren.toast('Please say briefly what does not match.', 'warning'); return; }
            Wren.api('/api/person-documents/' + doc.id + '/id-check',
              { method: 'POST', body: { outcome: 'mismatch', matched: matched(), reason: reason.trim() } })
              .then(function (r) {
                Wren.toast(r.draft_saved
                  ? 'Draft saved — send it from Messages.'
                  : 'Recorded, but the draft could not be written — message the family yourself.',
                  r.draft_saved ? 'success' : 'warning');
                var x = document.querySelector('.wren-modal-overlay .modal-close');
                if (x) x.click();
                reload();
              })
              .catch(function (e) { Wren.toast(err(e), 'error'); });
          } },
        ]);
    });

    return wrap;
  }

  var CSS = ''
    + '.idc-wrap{display:grid;gap:12px}'
    + '.idc-card{border:1px solid var(--c-border);border-radius:10px;padding:12px;background:var(--c-surface-solid,var(--c-surface))}'
    + '.idc-head{display:flex;gap:10px;align-items:flex-start;margin-bottom:8px}'
    + '.idc-ic{font-size:1.3rem;line-height:1.1}'
    + '.idc-t{font-weight:700;font-size:.9rem;color:var(--c-text)}'
    + '.idc-sub{font-size:.74rem;color:var(--c-muted)}'
    + '.idc-view{border:1px solid var(--c-border);border-radius:8px;overflow:hidden;background:var(--c-bg,#000);min-height:60px}'
    + '.idc-img{display:block;width:100%;max-height:320px;object-fit:contain;background:#fff}'
    + '.idc-frame{display:block;width:100%;height:320px;border:0;background:#fff}'
    + '.idc-open{display:block;padding:6px 8px;font-size:.76rem;color:var(--c-link,var(--c-blue))}'
    + '.idc-loading,.idc-gone{padding:14px;font-size:.8rem;color:var(--c-muted)}'
    + '.idc-dlabel{font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;color:var(--c-muted);margin:12px 0 4px}'
    + '.idc-row{display:flex;align-items:center;gap:8px;padding:5px 0;font-size:.82rem;color:var(--c-text);cursor:pointer}'
    + '.idc-row-k{color:var(--c-muted);min-width:98px}'
    + '.idc-row-v{font-weight:700}'
    + '.idc-chk{accent-color:var(--c-blue);width:17px;height:17px;flex:0 0 17px}'
    + '.idc-slot-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}'
    + '.idc-slot-actions .btn{min-height:40px}'
    + '.idc-retain{margin-top:10px;font-size:.76rem;color:var(--c-muted);border-top:1px solid var(--c-border);padding-top:8px}'
    + '.idc-done{margin-top:10px;font-size:.8rem;border-radius:8px;padding:8px 10px}'
    + '.idc-done.ok{background:var(--c-ok-soft,rgba(34,197,94,.12));color:var(--c-text)}'
    + '.idc-done.bad{background:var(--c-warn-soft,rgba(245,158,11,.14));color:var(--c-text)}'
    + '.idc-muted{font-size:.78rem;color:var(--c-muted)}'
    + '.idc-empty{font-size:.8rem;color:var(--c-muted)}'
    /* b693 */
    + '.idc-shut{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:12px;font-size:.8rem;color:var(--c-muted);background:var(--c-surface-solid,var(--c-surface))}'
    + '.idc-shut .btn{min-height:40px}'
    + '.idc-logged{padding:6px 8px;font-size:.74rem;color:var(--c-muted);background:var(--c-surface-solid,var(--c-surface))}'
    + '.idc-imm{display:flex;flex-wrap:wrap;gap:6px}'
    + '.idc-pill{display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:6px 12px;border:1px solid var(--c-border);border-radius:999px;font-size:.82rem;color:var(--c-text);cursor:pointer}'
    + '.idc-pill input{accent-color:var(--c-blue)}'
    + '.idc-status{border:1px solid var(--c-border);border-radius:10px;padding:12px;background:var(--c-surface-solid,var(--c-surface));display:grid;gap:6px}'
    + '.idc-status-line{font-weight:700;font-size:.88rem;color:var(--c-text)}'
    + '.idc-chip{display:inline-block;border-radius:999px;padding:2px 10px;font-size:.74rem;font-weight:700;border:1px solid var(--c-border);color:var(--c-text)}'
    + '.idc-chip.checked{background:var(--c-ok-soft,transparent);border-color:var(--c-ok)}'
    + '.idc-chip.waiting{background:var(--c-warn-soft,transparent);border-color:var(--c-warn)}'
    + '.idc-chip.bring_in{background:var(--c-info-soft,transparent);border-color:var(--c-blue)}'
    + '.idc-facts{font-size:.8rem;color:var(--c-text);display:grid;gap:2px}'
    + '.idc-facts span{color:var(--c-muted)}'
    + '.idc-status .btn{min-height:40px;justify-self:start}';

  /* ── b693 — the line at the top: where this child stands, and the facts ──── */
  function howWord(d) {
    if (!d || !d.seen) return 'not seen yet';
    return 'seen ' + (d.seen_on ? fmtDate(d.seen_on) : '') + (d.how === 'in_person' ? ' (in person)' : d.how === 'upload' ? ' (from the upload)' : '');
  }
  function statusBlock(data, o, reload) {
    var st = data.status;
    var box = document.createElement('div');
    box.className = 'idc-status';
    if (!st) return box;
    box.innerHTML = '<div><span class="idc-chip ' + esc(st.state) + '">' + esc(st.label || '') + '</span></div>'
      + '<div class="idc-status-line">' + esc(st.line || '') + '</div>'
      + '<div class="idc-facts">'
      + '<div><span>Red Book:</span> ' + esc(howWord(st.red_book)) + '</div>'
      + '<div><span>Birth certificate:</span> ' + esc(howWord(st.birth_cert)) + '</div>'
      + '<div><span>Date of birth matches:</span> ' + (st.dob_matches === true ? 'yes' : st.dob_matches === false ? '<b>no</b>' : 'not recorded') + '</div>'
      + '<div><span>Immunisations:</span> ' + (st.immunisations_label
          ? esc(st.immunisations_label) + (st.immunisations_seen_on ? ' (seen ' + fmtDate(st.immunisations_seen_on) + ')' : '')
          : 'not recorded') + '</div>'
      + '</div>'
      + (data.facts_ready && st.state !== 'checked'
          ? '<button type="button" class="btn btn-ghost btn-sm idc-inperson">Seen in person…</button>' : '');
    var b = box.querySelector('.idc-inperson');
    if (b) b.addEventListener('click', function () { inPersonModal(data, o, reload); });
    return box;
  }

  function inPersonModal(data, o, reload) {
    var st = data.status || {};
    var imm = Object.keys(data.immunisation_choices || {}).map(function (k) {
      return '<option value="' + k + '">' + esc(data.immunisation_choices[k]) + '</option>';
    }).join('');
    Wren.modal('Seen in person', ''
      + '<div style="display:grid;gap:12px">'
      + '<div style="font-size:.84rem;color:var(--c-muted)">For a family who brought them in. Nothing is scanned or stored: Wren keeps what you record here.</div>'
      + '<label class="idc-row"><input type="checkbox" class="idc-chk" id="idc-ip-rb"' + (st.red_book && st.red_book.seen ? '' : ' checked') + '> I have seen the Red Book immunisation page</label>'
      + '<label class="idc-row"><input type="checkbox" class="idc-chk" id="idc-ip-bc"' + (st.birth_cert && st.birth_cert.seen ? '' : ' checked') + '> I have seen the birth certificate</label>'
      + '<div class="form-group"><label class="form-label" for="idc-ip-dob">Does the date of birth match Wren ('
      +   esc(data.details && data.details.date_of_birth ? fmtDate(data.details.date_of_birth) : 'none recorded') + ')?</label>'
      + '<select class="form-control" id="idc-ip-dob"><option value="">Choose…</option><option value="yes">Yes, it matches</option><option value="no">No, it does not match</option></select></div>'
      + '<div class="form-group"><label class="form-label" for="idc-ip-imm">Immunisations on the Red Book page</label>'
      + '<select class="form-control" id="idc-ip-imm"><option value="">Choose…</option>' + imm + '</select></div>'
      + (data.record_cert_ref ? '<div class="form-group"><label class="form-label" for="idc-ip-ref">Certificate reference</label>'
          + '<input type="text" class="form-control" id="idc-ip-ref" maxlength="60" autocomplete="off"></div>' : '')
      + '</div>',
      [
        { label: 'Cancel', class: 'btn-ghost' },
        { label: 'Save the check', class: 'btn-primary', close: false, action: function () {
          var g = function (id) { return document.getElementById(id); };
          var body = { child_id: o.childId, red_book: g('idc-ip-rb').checked, birth_cert: g('idc-ip-bc').checked };
          if (!body.red_book && !body.birth_cert) { Wren.toast('Tick the Red Book, the birth certificate, or both.', 'warning'); return; }
          if (!g('idc-ip-dob').value) { Wren.toast('Say whether the date of birth matches.', 'warning'); return; }
          body.dob_matches = g('idc-ip-dob').value === 'yes';
          if (body.red_book) {
            if (!g('idc-ip-imm').value) { Wren.toast('Choose what the immunisation page shows.', 'warning'); return; }
            body.immunisations = g('idc-ip-imm').value;
          }
          if (g('idc-ip-ref') && g('idc-ip-ref').value.trim()) body.cert_ref = g('idc-ip-ref').value.trim();
          Wren.api('/api/person-documents/id-checks/in-person', { method: 'POST', body: body })
            .then(function () {
              Wren.toast('Check saved on the child’s record.', 'success');
              var x = document.querySelector('.wren-modal-overlay .modal-close');
              if (x) x.click();
              reload();
            })
            .catch(function (e) { Wren.toast(err(e), 'error'); });
        } },
      ]);
  }

  function ensureCss() {
    if (document.getElementById('idc-css')) return;
    var st = document.createElement('style');
    st.id = 'idc-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  /**
   * @param {{el:HTMLElement|string, childId:number, showEmpty?:boolean}} o
   *   showEmpty — the child profile wants a "nothing sent yet" line; the
   *   Admissions drawer would rather the section disappear.
   */
  function mount(o) {
    var el = typeof o.el === 'string' ? document.querySelector(o.el) : o.el;
    if (!el) return;
    ensureCss();
    el.innerHTML = '<div class="idc-empty">Loading…</div>';
    var reload = function () { mount(o); };

    Wren.api('/api/person-documents/id-checks?child_id=' + encodeURIComponent(o.childId))
      .then(function (data) {
        freeBlobs();
        if (data.migration_pending) {
          el.innerHTML = '<div class="idc-empty">Document checking needs its migration applied '
            + '(migrations/2026-11-06-b569-id-documents-verify-then-delete.sql).</div>';
          return;
        }
        var docs = data.documents || [];
        if (!docs.length) {
          el.innerHTML = o.showEmpty
            ? '<div class="idc-empty">' + (data.enabled
              ? 'Nothing sent yet. The family is asked for the Red Book page and birth certificate on the registration link, and can send them from the parents app.'
              : 'Uploading is switched off, so families are not asked to send these. Turn it on in Data governance → Retention schedule. You can still record a check made in person.') + '</div>'
            : '';
          if (!o.showEmpty && el.parentElement && el.dataset.hideWhenEmpty === '1') {
            el.parentElement.style.display = 'none';
          }
          /* b693 — the status and "Seen in person" are there even with nothing
             uploaded: a family who brings them in never uploads anything. */
          if (o.showEmpty || o.showStatus) el.insertBefore(statusBlock(data, o, reload), el.firstChild);
          return;
        }
        var wrap = document.createElement('div');
        wrap.className = 'idc-wrap';
        wrap.appendChild(statusBlock(data, o, reload));
        docs.forEach(function (d) { wrap.appendChild(docCard(d, data, reload)); });
        el.innerHTML = '';
        el.appendChild(wrap);
      })
      .catch(function (e) {
        el.innerHTML = '<div class="idc-empty">Could not load the documents sent for checking.</div>';
        console.error('[b569] id-checks load:', err(e));
      });
  }

  window.WrenIdDocCheck = { mount: mount };
})();
