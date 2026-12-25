/* === CoreScope — node-reach.js ===
   Standalone per-node "Reach" page: importance stats + a map of the node's
   bidirectional RF links + a link table. Registered as page 'node-reach'
   (route #/nodes/<pubkey>/reach), mirroring node-analytics.js. */
'use strict';
// i18n.js defines tr()/trn(); sandboxes that load this file alone get English.
var tr = globalThis.tr || function (s, p) { return p ? s.replace(/\{(\w+)\}/g, function (m, k) { return Object.prototype.hasOwnProperty.call(p, k) ? String(p[k]) : m; }) : s; };
var trn = globalThis.trn || function (n, one, other, p) { return tr(n === 1 ? one : other, Object.assign({ count: n }, p)); };
(function () {
  var qmap = null;       // map controller from NodeReachMap.render (built once per load)
  var current = null;
  var loadGen = 0;       // bumped per load + on destroy; guards against in-flight races
  var DEFAULT_DAYS = 7;  // single JS source for the default window (mirrors the server default)
  var coverageOn = false; // mobile-client RX coverage hex layer (deep-linked ?coverage=1)
  var covHandle = null;   // handle from NodeReachCoverage.addLayer (off() to remove)

  // setCoverageHash reflects the coverage toggle in the URL hash without
  // re-triggering the router (history.replaceState, not location.hash =).
  function setCoverageHash(on) {
    var h = location.hash.replace(/([?&])coverage=1/, '$1').replace(/[?&]$/, '');
    if (on) { h += (h.indexOf('?') >= 0 ? '&' : '?') + 'coverage=1'; }
    try { history.replaceState(null, '', h || location.pathname + location.search); } catch (e) {}
  }

  // Single source of the bottleneck tiers: colour + threshold + colour-blind
  // glyph + legend text. The map legend and the table both read from this.
  // A one-way link has bottleneck 0 (one direction is 0) — its own tier so it
  // reads as "no two-way", not as a poor two-way (which would be red/weak).
  // label and legend are English; tr() them where shown.
  var TIERS = [
    { min: 300, label: 'strong', varName: '--link-strong', glyph: '●●●', legend: 'strong (≥300)' },
    { min: 100, label: 'medium', varName: '--link-medium', glyph: '●●', legend: 'medium (100–299)' },
    { min: 1, label: 'weak', varName: '--link-weak', glyph: '●', legend: 'weak (<100)' },
    { min: 0, label: 'one-way', varName: '--link-oneway', glyph: '○', legend: 'one-way (no two-way)' }
  ];
  function tierOf(b) {
    for (var i = 0; i < TIERS.length; i++) {
      if (b >= TIERS[i].min) return TIERS[i];
    }
    return TIERS[TIERS.length - 1];
  }

  // The server answers 429 + Retry-After while it is computing other uncached
  // reports. Retry that here rather than in api(): login, signup and the other
  // rate-limited endpoints also answer 429, and those must not auto-retry.
  // Returns the wait in ms before the next attempt, or -1 to give up.
  var BUSY_MAX_RETRIES = 5;
  function reachRetryDelayMs(err, retriesSoFar) {
    if (!err || err.status !== 429 || retriesSoFar >= BUSY_MAX_RETRIES) return -1;
    var s = parseInt(err.retryAfter, 10); // an HTTP-date or a missing header → NaN
    if (!(s > 0)) s = 2;
    return Math.min(s, 30) * 1000;
  }

  // Rank card value: "Not ranked" when degree_rank is 0, plus a leaderboard link (#2100).
  // A ranked node opens the unfiltered list with its row highlighted (the server
  // picks the page; rank ties make a client-side page guess wrong); an unranked
  // one opens the top of the list.
  function rankValueHtml(imp, pubkey) {
    var board = '#/analytics?tab=neighbor-rank';
    if (imp.degree_rank > 0) {
      board += '&focus=' + encodeURIComponent(pubkey);
    }
    var val = imp.degree_rank > 0 ? '#' + imp.degree_rank + ' / ' + imp.nodes_with_edges : tr('Not ranked');
    return { html: escapeHtml(val) + ' <a class="nq-link nq-board-link" href="' + board + '">' + tr('View leaderboard') + '</a>' };
  }
  function statCard(label, value, descShort, descFull) {
    return '<div class="analytics-stat-card" title="' + escapeHtml(tr(descFull)) + '">' +
      '<div class="analytics-stat-label">' + escapeHtml(tr(label)) + '</div>' +
      '<div class="analytics-stat-value">' + (value && value.html ? value.html : escapeHtml(String(value))) + '</div>' +
      '<div class="analytics-stat-desc">' + escapeHtml(tr(descShort)) + '</div></div>';
  }

  function linkRow(i, l) {
    var dist = l.distance_km != null ? Number(l.distance_km).toFixed(1) : '—';
    var dir = l.bidir ? '' : (l.we_hear > 0 ? tr('incoming') : tr('outgoing'));
    var href = '#/nodes/' + encodeURIComponent(l.pubkey);
    var t = tierOf(l.bottleneck);
    return '<tr' + (l.bidir ? '' : ' class="nq-oneway"') + '>' +
      '<td class="nq-num">' + i + '</td>' +
      '<td><a href="' + href + '" class="nq-link">' + escapeHtml(l.name || l.pubkey.slice(0, 8)) + '</a>' +
      (dir ? ' <span class="nq-dir">' + dir + '</span>' : '') + '</td>' +
      '<td class="nq-n">' + l.we_hear + '</td>' +
      '<td class="nq-n">' + l.they_hear + '</td>' +
      '<td class="nq-n" title="' + tr(t.label) + '"><span class="nq-tier" style="color:var(' + t.varName + ')">' + l.bottleneck +
      '</span><span class="nq-tier-glyph" style="color:var(' + t.varName + ')">' + t.glyph + '</span></td>' +
      '<td class="nq-n">' + dist + '</td></tr>';
  }

  function farthestLinkDistanceKm(links) {
    var farthest = null;
    for (var i = 0; i < links.length; i++) {
      var km = links[i].distance_km;
      if (Number.isFinite(km) && km >= 0 && (farthest === null || km > farthest)) farthest = km;
    }
    return farthest;
  }

  function dayBtn(d, cur, label) {
    var on = d === cur;
    return '<button data-days="' + d + '" aria-pressed="' + (on ? 'true' : 'false') + '"' +
      (on ? ' class="active"' : '') + '>' + label + '</button>';
  }

  // #1865: which region scopes this node serves, on the report itself so a
  // printed or shared reach page carries it. Two different claims, never
  // conflated: "Scope" is INFERRED from the transport scope of observed
  // adverts, while "Configured scope" is CONFIRMED, read back off the node by
  // an observer /neighbors report. Confirmed wins the line when both exist,
  // and an empty confirmed value is itself a statement ("responded, none
  // configured") rather than missing data, so it renders too.
  function scopeLineHtml(n) {
    var hasConfirmed = typeof n.configured_scope === 'string';
    if (!hasConfirmed && !n.default_scope) return '';
    if (hasConfirmed) {
      var at = n.configured_scope_at ? ' ' + tr('Last confirmed {time}.', { time: n.configured_scope_at }) : '';
      var val = n.configured_scope === ''
        ? '<span class="nq-scope-none">' + tr('none configured') + '</span>'
        : '<code>' + escapeHtml(n.configured_scope) + '</code>';
      return '<div class="nq-scope">' + tr('Configured scope') + ' ' +
        '<span class="nq-scope-ok" aria-label="' + tr('confirmed') + '">✓</span> ' + val +
        '<span class="nq-scope-src" title="' + tr('Read back off the node via an observer /neighbors report (status=responded).') +
        escapeHtml(at) + '"> ' + tr('confirmed') + '</span></div>';
    }
    return '<div class="nq-scope">' + tr('Scope') + ' <code>' + escapeHtml(n.default_scope) + '</code>' +
      '<span class="nq-scope-src" title="' + tr('Inferred from the transport scope of observed adverts, not read back off the node.') + '"> ' + tr('observed') + '</span></div>';
  }

  // Prefix-length wording follows pathTrust.minHashBytesForMapping, reported
  // by the server as min_prefix_bytes (1 = every length).
  function prefixRangeText(minBytes) {
    var m = Number(minBytes);
    if (!(m >= 2)) return tr('1, 2 or 3 bytes');
    return m >= 3 ? tr('3 bytes') : tr('2 or 3 bytes');
  }

  // Empty-state wording for the same setting: "1–3 byte", "2–3 byte" or "3-byte".
  function uniquePrefixText(minBytes) {
    var m = Number(minBytes);
    if (!(m >= 2)) return tr('1–3 byte');
    return m >= 3 ? tr('3-byte') : tr('2–3 byte');
  }

  var SHORT_ICON = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>';
  var SHORT_ICON_DONE = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg>';

  function headerHtml(n, nodeName, days, minBytes) {
    return '<div class="nq-head">' +
      '<a class="nq-back" href="#/nodes/' + encodeURIComponent(n.pubkey) + '" aria-label="' + tr('Back to {name} detail', { name: nodeName }) + '">← ' + tr('Back to {name}', { name: nodeName }) + '</a>' +
      '<h2 class="nq-title">' + tr('{name} — Reach', { name: nodeName }) + '</h2>' +
      '<div class="nq-sub">' + escapeHtml(n.role ? tr(n.role) : tr('Unknown role')) + ' · ' + tr('two-way RF link reach') + '</div>' +
      scopeLineHtml(n) +
      '<div class="nq-note">' + tr('Reach uses path prefixes of {bytes}. A hop is attributed only when its prefix matches a single known relay. Link distances use reported positions.', { bytes: prefixRangeText(minBytes) }) + '</div>' +
      '<div class="analytics-time-range nq-noprint" id="nqDays" style="margin-top:8px">' +
      dayBtn(1, days, '24h') + dayBtn(7, days, '7d') + dayBtn(14, days, '14d') + dayBtn(30, days, '30d') +
      '</div>' +
      '<div class="nq-short-row nq-noprint"><button id="nqShortUrlBtn" class="btn-primary" title="' + tr('Short URL using an 8-char pubkey prefix, easier to send over the mesh (#2714)') + '">' + SHORT_ICON + ' ' + tr('Copy short URL') + '</button></div>' +
      '</div>';
  }

  function wireHeader(container, pubkey) {
    var bar = container.querySelector('#nqDays');
    if (!bar) return;
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-days]');
      if (b) load(container, pubkey, parseInt(b.getAttribute('data-days'), 10), false);
    });
    var shortBtn = container.querySelector('#nqShortUrlBtn');
    if (shortBtn) shortBtn.addEventListener('click', function () {
      window.copyToClipboard(nodeShortUrl(pubkey, 'reach'), function () {
        shortBtn.innerHTML = SHORT_ICON_DONE + ' ' + tr('Copied!');
        setTimeout(function () { shortBtn.innerHTML = SHORT_ICON + ' ' + tr('Copy short URL'); }, 2000);
      });
    });
  }

  function printReport() {
    // Leaflet only renders tiles for the on-screen size; on a wide screen the
    // printed page is narrower and the right half is clipped. Resize the map to
    // the print width (single source: --nq-print-width) and invalidate first.
    var mapEl = document.getElementById('nqMap');
    if (qmap && qmap.map && mapEl) {
      var pw = getComputedStyle(document.documentElement).getPropertyValue('--nq-print-width').trim() || '680px';
      mapEl.style.width = pw;
      qmap.map.invalidateSize();
      try { qmap.map.fitBounds(qmap.bounds, { padding: [20, 20] }); } catch (e) {}
      // Wait for layout to settle (two animation frames) instead of a fixed
      // sleep that races the browser reflow.
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          window.print();
          mapEl.style.width = '';
          qmap.map.invalidateSize();
          try { qmap.map.fitBounds(qmap.bounds, { padding: [30, 30] }); } catch (e) {}
        });
      });
    } else {
      window.print();
    }
  }

  // isInitial=true shows the centred loader (first paint); time-range changes
  // pass false so the current report stays on screen until the swap (no flash).
  // Config is awaited before any report renders, so the flag is known here.
  function lpNote() { return window.LocationPrivacy ? window.LocationPrivacy.approxNoteHtml('positions') : ''; }

  async function load(container, pubkey, days, isInitial) {
    var myGen = ++loadGen;
    // Wait for server config so the coverage flag (read just below and in the
    // actions bar markup) is populated even on a direct land on this route — a
    // race that otherwise hides the coverage toggle (#13).
    try { await window.MeshConfigReady; } catch (e) {}
    if (myGen !== loadGen) return; // superseded by a newer load while waiting
    current = { pubkey: pubkey, days: days };
    coverageOn = window.MC_CLIENT_RX_COVERAGE === true && (typeof getHashParams === 'function' && getHashParams().get('coverage') === '1');
    if (covHandle) { try { covHandle.off(); } catch (e) {} covHandle = null; }
    if (qmap) { qmap.destroy(); qmap = null; }
    if (isInitial) {
      container.innerHTML = '<div class="nq-load">' + tr('Loading reach…') + '</div>';
    }

    var d;
    for (var retries = 0; ; retries++) {
      try {
        d = await api('/nodes/' + encodeURIComponent(pubkey) + '/reach?days=' + days, { ttl: 30000 });
        break;
      } catch (e) {
        if (myGen !== loadGen) return; // superseded or destroyed mid-flight
        var wait = reachRetryDelayMs(e, retries);
        if (wait < 0) {
          container.innerHTML = '<div id="nq-report"><div class="nq-error">' + tr('Failed to load reach: {message}', { message: escapeHtml(e.message) }) + '</div></div>';
          return;
        }
        container.innerHTML = '<div id="nq-report"><div class="nq-load nq-busy">' + tr('Reach is busy computing other reports, retrying in {seconds} s…', { seconds: wait / 1000 }) + '</div></div>';
        await new Promise(function (r) { setTimeout(r, wait); });
        if (myGen !== loadGen) return; // navigated away or picked another window while waiting
      }
    }
    if (myGen !== loadGen) return; // a newer load (or destroy) won the race
    current.data = d;
    var n = d.node;
    var nodeName = escapeHtml(n.name || n.pubkey.slice(0, 12));
    var imp = d.importance || {};
    var twoWay = d.links.filter(function (l) { return l.bidir; });

    if (!d.reliable_tokens || d.reliable_tokens.length === 0) {
      // nodeName is already escaped; build then assign (keeps it off the
      // innerHTML line for the XSS-sink gate, like statsHtml below).
      var emptyHtml = '<div id="nq-report">' + headerHtml(n, nodeName, days, d.min_prefix_bytes) +
        '<div class="nq-msg">' + tr('This node has no unique {bytes} prefix, so it cannot be reliably identified in paths — no link data available.', { bytes: uniquePrefixText(d.min_prefix_bytes) }) + '</div></div>';
      container.innerHTML = emptyHtml;
      wireHeader(container, pubkey);
      return;
    }

    var partial = d.window.truncated === true;
    var statsHtml = headerHtml(n, nodeName, days, d.min_prefix_bytes) +
      '<div class="nq-body">' +
      '<div class="nq-group-h">' + tr('Network position (neighbour graph)') + '</div>' +
      '<div class="analytics-stats">' +
      statCard('Neighbours', imp.neighbor_degree, 'Distinct neighbours',
        'Distinct neighbours in the neighbour graph (advert first-hop + observer last-hop, geo-filtered). The graph drops a link that was not seen for some days (5 unless the server is set otherwise), whatever window this page shows.') +
      statCard('Rank', rankValueHtml(imp, pubkey), 'Rank by neighbour count',
        'Rank by neighbour count among the listed nodes that have edges (hidden and blacklisted nodes are not ranked). #1 = most-connected node in the network.') +
      '</div>' +
      '<div class="nq-group-h">' + tr('Last {days} days', { days: d.window.days }) + '</div>' +
      (partial ? '<div class="nq-note" role="status"><strong>' + tr('Partial results.') + '</strong> ' +
        tr('The scan reached its observation limit. Some links may be missing and counts may be low.') +
        (d.window.days > 1 ? ' ' + tr('Try a shorter window.') : '') + '</div>' : '') +
      '<div class="analytics-stats">' +
      statCard('Links', d.links.length, 'Neighbours seen this window',
        'Distinct direct neighbours seen in paths this window (any direction).') +
      statCard('Two-way', imp.bidirectional_links, 'Heard both directions',
        'Neighbours heard in BOTH directions — stable links. Counts mid-path adjacency, so can exceed Neighbours.') +
      statCard('Relay obs', imp.relay_observations, 'Times seen in a path',
        'Observations where this node appears anywhere in the path (its relay throughput).') +
      statCard('Direct observers', imp.direct_observers, 'Heard it at 0 hops',
        'Stations that received this node directly, at 0 hops.') +
      '</div>';

    if (!d.links.length) {
      var emptyMessage = partial
        ? tr('No RF links were found in the observations checked.')
        : tr('No observed RF links in the last {days} days — this node advertises but hasn’t been seen relaying traffic (or no observers captured it). Try a longer window.', { days: d.window.days });
      container.innerHTML = '<div id="nq-report">' + lpNote() + statsHtml +
        '<div class="nq-empty">' + emptyMessage + '</div></div></div>';
      wireHeader(container, pubkey);
      return;
    }

    container.innerHTML = '<div id="nq-report">' + lpNote() + statsHtml +
      '<div class="nq-actions nq-noprint">' +
      '<fieldset class="nq-filter"><legend>' + tr('Show one-way links') + '</legend>' +
      '<label for="nqIncoming"><input type="checkbox" id="nqIncoming"> ' + tr('incoming') + ' <span class="nq-dir">(' + tr('we hear them') + ')</span></label>' +
      '<label for="nqOutgoing"><input type="checkbox" id="nqOutgoing"> ' + tr('outgoing') + ' <span class="nq-dir">(' + tr('they hear us') + ')</span></label>' +
      '</fieldset>' +
      (window.MC_CLIENT_RX_COVERAGE ? '<label for="nqCoverage"><input type="checkbox" id="nqCoverage"' + (coverageOn ? ' checked' : '') + '> ' + tr('coverage') + ' <span class="nq-dir">(' + tr('where clients heard it') + ')</span></label>' : '') +
      '<span id="nqCount" class="nq-count" aria-live="polite"></span>' +
      '<button id="nqPrintBtn" class="btn-primary nq-print-btn">' + tr('Print / PDF') + '</button>' +
      '</div>' +
      (window.MC_CLIENT_RX_COVERAGE ? '<div class="nq-cov-legend nq-noprint' + (coverageOn ? '' : ' is-hidden') + '" id="nqCovLegend">' +
      '<span><i style="background:var(--nq-cov-strong)"></i>' + tr('strong') + '</span>' +
      '<span><i style="background:var(--nq-cov-mid)"></i>' + tr('medium') + '</span>' +
      '<span><i style="background:var(--nq-cov-weak)"></i>' + tr('weak') + '</span>' +
      '<span><i style="background:var(--nq-cov-grey)"></i>' + tr('no signal') + '</span>' +
      '</div>' : '') +
      '<div id="nqNoGps" class="nq-nogps"></div>' +
      '<div id="nqMap" class="nq-map"></div>' +
      '<table class="nq-table"><thead><tr><th>#</th><th>' + tr('Neighbour') + '</th><th>' + tr('we hear') + '</th>' +
      '<th>' + tr('they hear us') + '</th><th title="' + tr('smaller of we-hear / they-hear — gates two-way stability') + '">' + tr('bottleneck') + '</th>' +
      '<th>' + tr('distance (km)') + '</th></tr></thead><tbody id="nqRows"></tbody></table>' +
      '</div></div>';

    // Build the map ONCE; toggles update the link layer in place (no flicker).
    if (window.NodeReachMap && n.lat != null) {
      qmap = window.NodeReachMap.render('nqMap', n, TIERS);
    }

    var farLeftOut = d.far_links_left_out ? trn(d.far_links_left_out, '{count} possible neighbour over {distance} away left out: only a 3-byte hash or a direct reception proves such a link.', '{count} possible neighbours over {distance} away left out: only a 3-byte hash or a direct reception proves such a link.', { distance: formatDistance(100) }) : '';
    var lastList = []; // most recent filtered link list (so the coverage toggle can restore lines)
    // Two-way links are always shown; the two checkboxes add the asymmetric ones.
    function paint() {
      var inc = document.getElementById('nqIncoming').checked;
      var out = document.getElementById('nqOutgoing').checked;
      var list = d.links.filter(function (l) {
        if (l.bidir) return true;
        var weOnly = l.we_hear > 0 && l.they_hear === 0;
        return (inc && weOnly) || (out && !weOnly);
      }).sort(function (a, b) {
        return (b.bidir - a.bidir) || (b.bottleneck - a.bottleneck) ||
          ((b.we_hear + b.they_hear) - (a.we_hear + a.they_hear));
      });
      document.getElementById('nqRows').innerHTML = list.map(function (l, i) { return linkRow(i + 1, l); }).join('');
      var farthest = farthestLinkDistanceKm(list);
      document.getElementById('nqCount').textContent =
        tr('showing {shown} of {total} ({twoway} two-way)', { shown: list.length, total: d.links.length, twoway: twoWay.length }) +
        (farthest === null ? '' : ' · ' + tr('Farthest shown: {distance}', { distance: formatDistance(farthest) }));
      var noGps = list.filter(function (l) { return l.lat == null || l.lon == null; }).length;
      document.getElementById('nqNoGps').textContent =
        (noGps ? trn(noGps, '{count} link has no location and is not drawn on the map.', '{count} links have no location and are not drawn on the map.') + ' ' : '') + farLeftOut;
      lastList = list;
      if (qmap) qmap.setLinks(coverageOn ? [] : list);
    }
    paint();
    document.getElementById('nqIncoming').addEventListener('change', paint);
    document.getElementById('nqOutgoing').addEventListener('change', paint);
    document.getElementById('nqPrintBtn').addEventListener('click', printReport);

    // Coverage overlay (fork): toggles the mobile-client RX hex layer in place and
    // hides the link lines under it (declutter) — the table still lists every link.
    var covLegend = document.getElementById('nqCovLegend');
    function applyCoverage() {
      if (covLegend) covLegend.classList.toggle('is-hidden', !coverageOn);
      if (coverageOn) {
        if (qmap && window.NodeReachCoverage && !covHandle) covHandle = window.NodeReachCoverage.addLayer(qmap.map, pubkey, days);
      } else if (covHandle) {
        try { covHandle.off(); } catch (e) {}
        covHandle = null;
      }
      if (qmap) qmap.setLinks(coverageOn ? [] : lastList);
    }
    var covCb = document.getElementById('nqCoverage');
    if (covCb) covCb.addEventListener('change', function (e) {
      coverageOn = e.target.checked;
      setCoverageHash(coverageOn);
      applyCoverage();
    });
    if (coverageOn) applyCoverage(); // deep-linked ?coverage=1: add layer + hide lines now

    wireHeader(container, pubkey);
  }

  function init(container, routeParam) {
    if (!routeParam || !routeParam.endsWith('/reach')) {
      container.innerHTML = '<div class="nq-load">' + tr('Invalid reach URL') + '</div>';
      return;
    }
    load(container, routeParam.slice(0, -'/reach'.length), DEFAULT_DAYS, true);
  }

  function destroy() {
    loadGen++; // invalidate any in-flight load so it won't mutate a foreign container
    if (covHandle) { try { covHandle.off(); } catch (e) {} covHandle = null; }
    if (qmap) { qmap.destroy(); qmap = null; }
    current = null;
  }

  if (typeof window !== 'undefined') {
    // #1865: exposed so the helper tests can assert what the scope line RENDERS
    // rather than grepping this file, the same reason map.js exposes its label
    // builder (#1356/#1933).
    window.__meshcoreReachInternals = {
      scopeLineHtml: scopeLineHtml, rankValueHtml: rankValueHtml,
      reachRetryDelayMs: reachRetryDelayMs, prefixRangeText: prefixRangeText, uniquePrefixText: uniquePrefixText, farthestLinkDistanceKm: farthestLinkDistanceKm
    };
  }

  registerPage('node-reach', { init: init, destroy: destroy });
})();
