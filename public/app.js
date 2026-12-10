// Market Lab front end. Plain JS, no build step. All venue text is escaped before it reaches the DOM.
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cents = p => p == null ? '—' : (p * 100).toFixed(p * 100 % 1 ? 1 : 0) + '¢';
const usd = x => x == null ? '—' : (x < 0 ? '−$' : '$') + Math.abs(x).toFixed(2);
const pct = x => x == null ? '—' : (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(1) + '%';
const ago = s => { if (!s) return '—'; const d = Math.floor(Date.now() / 1000) - s; return d < 90 ? d + 's ago' : d < 5400 ? Math.round(d / 60) + 'm ago' : d < 172800 ? Math.round(d / 3600) + 'h ago' : Math.round(d / 86400) + 'd ago'; };
const until = s => { if (!s) return '—'; const d = s - Math.floor(Date.now() / 1000); if (d < 0) return 'closed'; return d < 5400 ? Math.round(d / 60) + 'm' : d < 172800 ? Math.round(d / 3600) + 'h' : Math.round(d / 86400) + 'd'; };
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
const marketUrl = (venue, m) => venue === 'kalshi' ? `https://kalshi.com/markets/${esc(m.split('-')[0].toLowerCase())}` : `https://polymarket.us/market/${esc(m)}`;
const venueName = v => v === 'kalshi' ? 'Kalshi' : 'Polymarket US';

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const tok = store.get('adminToken'); if (tok && path.startsWith('/api/admin/')) headers.authorization = 'Bearer ' + tok;
  if (opts.body && typeof opts.body !== 'string') { headers['content-type'] = 'application/json'; opts.body = JSON.stringify(opts.body); }
  const r = await fetch(path, { ...opts, headers });
  const j = await r.json().catch(() => ({ error: 'bad response' }));
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

// ---------- tabs ----------
let tab = (location.hash || '#now').slice(1);
function show(t) {
  tab = ['now', 'signals', 'research', 'twins', 'auto'].includes(t) ? t : 'now';
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === tab));
  if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
  refresh();
}
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) show(b.dataset.tab); });
window.addEventListener('hashchange', () => show(location.hash.slice(1)));

// ---------- Now ----------
const FAMILIES = { all: 'All', structural: 'Structural', 'cross-venue': 'Cross-venue', research: 'Research' };
let fam = store.get('fam') || 'all', signalsCache = null, showRetired = store.get('showRetired') === '1';
function recordLine(r) {
  if (!r || !r.emitted) return 'No record yet: first emissions are being logged.' + (r?.priorVersionEmissions ? ` (${r.priorVersionEmissions} earlier-version emissions kept in the ledger.)` : '');
  const v = (r.voided ? ` ${r.voided} voided as not executable on fresh books.` : '') + (r.priorVersionEmissions ? ` (v${r.version} only; ${r.priorVersionEmissions} earlier-version emissions kept in the ledger.)` : '');
  if (!r.resolved) return `${r.emitted} logged (${r.events} distinct events) since ${ago(r.since)}, none settled yet.${v}`;
  return `${r.resolved} settled of ${r.emitted} (${r.resolvedEvents} events, ${r.eventsProfitable} of them profitable): ${pct(r.returnPerDollar)} per dollar after fees (${usd(r.pnl)} on ${usd(r.cost)}).${v}`;
}
function legLine(l) {
  return `<li>Buy <b>${esc(l.side.toUpperCase())}</b> @ ${cents(l.price)} on <a href="${marketUrl(l.venue, l.market)}" target="_blank" rel="noopener">${venueName(l.venue)}</a> <span class="muted small">${esc(l.market)}${l.note ? ' · ' + esc(l.note) : ''}</span></li>`;
}
function oppCard(o) {
  const def = (signalsCache || []).find(s => s.id === o.sig) || {};
  let edge = '';
  if (o.payoffMin != null) edge = `<span class="edge pos">+${usd(o.edge)}</span> locked on ${o.size} sets (${cents(o.perContract)} each), cost ${usd(o.cost)}`;
  else if (o.modelP != null) edge = `History says <b>${(o.modelP * 100).toFixed(0)}%</b> vs ask ${cents(o.legs[0].price)}: <span class="edge pos">${cents(o.perContract)}</span> per contract after fee`;
  else if (o.sig === 'XV-GAP') edge = `Kalshi mid ${cents(o.context?.kMid)} vs Polymarket ${cents(o.context?.pmMid)} (gap ${cents(Math.abs(o.context?.gap))})`;
  else if (o.sig === 'LATE-FAV') edge = `Favorite at ${cents(o.context?.mid)}, last trade ${Math.round((o.context?.ageS || 0) / 3600)}h ago`;
  const decide = o.context?.ttc != null ? `decides in ~${until(Math.floor(Date.now() / 1000) + o.context.ttc)}` : `closes in ${until(o.close)}`;
  const ret = def.status === 'retired' ? `<div class="rec"><span class="tag fail">retired</span> ${esc(def.retiredBecause || '')}</div>` : '';
  return `<article class="card"><div><span class="tag">${esc(def.family || '')}</span><span class="tag">${esc(o.sig)}</span><span class="muted small">${decide}</span></div>${ret}
    <h3>${esc(o.title || o.event || '')}</h3><div class="small muted">${esc(def.title || '')}</div>
    <ul class="legs">${o.legs.map(legLine).join('')}</ul><div class="small">${edge}</div>
    <div class="rec">Signal record: ${esc(recordLine(o.record))}</div><div class="rec">First seen ${ago(o.firstTs)}${o.cat ? ' · ' + esc(o.cat) : ''}</div></article>`;
}
async function renderNow() {
  if (!signalsCache) signalsCache = (await api('/api/signals')).signals;
  const d = await api('/api/opps');
  const def = o => signalsCache.find(s => s.id === o.sig) || {};
  const retired = d.list.filter(o => def(o).status === 'retired').length;
  const pool = d.list.filter(o => showRetired || def(o).status !== 'retired');
  $('#famChips').innerHTML = Object.entries(FAMILIES).map(([k, v]) => `<button class="chip${k === fam ? ' on' : ''}" data-fam="${k}">${v} (${k === 'all' ? pool.length : pool.filter(o => def(o).family === k).length})</button>`).join('') +
    (retired ? `<button class="chip${showRetired ? ' on' : ''}" data-retired="1">${showRetired ? 'Hide' : 'Show'} retired (${retired})</button>` : '');
  const list = pool.filter(o => fam === 'all' || def(o).family === fam);
  $('#nowAt').textContent = d.at ? 'updated ' + ago(d.at) : '';
  $('#oppList').innerHTML = list.length ? list.slice(0, 120).map(oppCard).join('') : '<div class="empty">Nothing live right now in this view. The collector checks every minute.</div>';
}
$('#famChips').addEventListener('click', e => {
  if (e.target.closest('[data-retired]')) { showRetired = !showRetired; store.set('showRetired', showRetired ? '1' : '0'); renderNow(); return; }
  const b = e.target.closest('[data-fam]'); if (b) { fam = b.dataset.fam; store.set('fam', fam); renderNow(); }
});

// ---------- Signals ----------
let research = null;
async function loadResearch() { if (!research) { try { research = await api('/api/research'); } catch { research = { error: true }; } } return research; }
async function renderSignals() {
  const [s, r] = await Promise.all([api('/api/signals'), loadResearch()]);
  signalsCache = s.signals;
  const hyp = Object.fromEntries((r.registry?.hypotheses || []).map(h => [h.id, h]));
  $('#sigList').innerHTML = s.signals.map(x => {
    const ev = String(x.evidence || '').split('/').map(id => hyp[id.trim()]).filter(Boolean);
    return `<article class="card"><div><span class="tag ${x.status === 'retired' ? 'fail' : 'pass'}">${esc(x.status || 'live')}</span><span class="tag">${esc(x.family)}</span><span class="tag">${esc(x.id)} v${x.v}</span><span class="muted small">${esc(x.venue)} · ${esc(x.speed)}</span></div>
      ${x.status === 'retired' ? `<p class="small"><b>Retired:</b> ${esc(x.retiredBecause || '')}</p>` : ''}
      <h3>${esc(x.title)}</h3><p class="small">${esc(x.rule)}</p><p class="small muted">Risk: ${esc(x.risk)}</p>
      <div class="kv"><span>Forward record</span><span>${esc(recordLine(x.forward))}</span></div>
      ${ev.map(h => `<div class="kv"><span>Evidence ${esc(h.id)}</span><span><span class="tag ${statusClass(h.status)}">${esc(h.status)}</span></span></div><p class="small muted">${esc(h.result || h.claim)}</p>`).join('')}
    </article>`;
  }).join('');
}
const statusClass = s => /passed/.test(s) ? 'pass' : /failed/.test(s) ? 'fail' : '';

// ---------- Research ----------
let hypFilter = 'all';
async function renderResearch() {
  const r = await loadResearch();
  if (r.error) { $('#resProtocol').innerHTML = '<div class="empty">Research results are not published yet.</div>'; return; }
  const p = r.registry.protocol;
  $('#resProtocol').innerHTML = `<div class="card"><h3>How a finding is judged</h3><p class="small">${esc(p.finding)}.</p>
    <div class="kv"><span>Discovery</span><span>${esc(p.splits.discovery)}</span></div><div class="kv"><span>Validation</span><span>${esc(p.splits.validation)}</span></div>
    <div class="kv"><span>Lockbox</span><span>${esc(p.splits.lockbox)}</span></div><div class="kv"><span>Fresh</span><span>${esc(p.splits.fresh)}</span></div>
    <p class="small muted">Costs: ${esc(p.costs)}. ${esc(p.weighting)}. ${esc(p.multiple_testing)}. Data: ${esc(r.data || '')}</p>
    <p class="small muted">Results published ${esc(r.published || '')}.</p></div>`;
  calChart(r.calibration || []);
  const counts = {}; for (const h of r.registry.hypotheses) { const k = h.status.split('-')[0]; counts[k] = (counts[k] || 0) + 1; }
  $('#hypChips').innerHTML = ['all', ...Object.keys(counts)].map(k => `<button class="chip${k === hypFilter ? ' on' : ''}" data-h="${k}">${k} (${k === 'all' ? r.registry.hypotheses.length : counts[k]})</button>`).join('');
  $('#hypList').innerHTML = r.registry.hypotheses.filter(h => hypFilter === 'all' || h.status.startsWith(hypFilter)).map(h => `<article class="card"><div><span class="tag">${esc(h.id)}</span><span class="tag ${statusClass(h.status)}">${esc(h.status)}</span></div>
    <h3>${esc(h.name)}</h3><p class="small">${esc(h.claim)}</p>${h.result ? `<p class="small"><b>Result:</b> ${esc(h.result)}</p>` : ''}<p class="small muted">Test: ${esc(h.test)}</p>
    ${h.novelty ? `<p class="small muted">${esc(h.novelty)}</p>` : ''}${(h.literature || []).map(l => `<div class="small"><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.title)}</a></div>`).join('')}</article>`).join('');
  const v2 = r.study_v2;
  if (v2) {
    const cell = x => x && x.mean != null ? `<span class="${x.mean > 0 ? 'pos' : 'neg'}">${pct(x.mean)}</span> <span class="muted">(${pct(x.lo)} … ${pct(x.hi)}, ${x.events} ev.)</span>` : '<span class="muted">too few</span>';
    $('#v2').innerHTML = `<h2>Execution test: re-priced at the real ask</h2><p class="note">${esc((r.registry.protocol.lessons || [])[0] || '')}</p>
      <div class="tablewrap"><table><thead><tr><th>Test</th><th>At real ask</th><th>Last + 1¢ (same rows)</th><th class="num">Quoted</th><th class="num">Ask − last</th></tr></thead><tbody>
      ${v2.ask_repricing.map(o => `<tr><td>${esc(o.split)} · ${esc(o.h)}<div class="small muted">${esc(o.rule)}</div></td><td class="small">${cell(o.at_real_ask)}</td><td class="small">${cell(o.last_plus_1c)}</td><td class="num">${o.with_quote}/${o.sampled}</td><td class="num">${o.ask_minus_last_cents_median ?? '—'}¢</td></tr>`).join('')}</tbody></table></div>
      <h2>Lockbox (opened once, frozen rules, last + 1¢)</h2><p class="note">These returns use the registered cost model (last trade + 1¢), which the execution test above shows is too lenient: every H001 row, including the large 6h and 1d figures, loses money when re-priced at the real ask.</p><div class="tablewrap"><table><thead><tr><th>Hypothesis</th><th>Rule</th><th>Return per $</th></tr></thead><tbody>
      ${v2.lockbox.filter(x => x.mean != null).map(x => `<tr><td>${esc(x.id)}</td><td>${esc(x.rule)}</td><td class="small">${cell(x)}</td></tr>`).join('')}</tbody></table></div>
      <h2>Calibration slope by horizon</h2><p class="note">Logistic slope of outcomes on market log-odds (1 = calibrated, above 1 = under-confident), from last trades.</p>
      <div class="tablewrap"><table><thead><tr><th>Split</th><th class="num">1d</th><th class="num">6h</th><th class="num">1h</th><th class="num">10m</th></tr></thead><tbody>
      ${['disc', 'val', 'lock'].map(sp => `<tr><td>${sp}</td>${['1d', '6h', '1h', '10m'].map(h => { const x = v2.slopes.find(z => z.split === sp && z.h === h); return `<td class="num">${x ? x.slope.toFixed(2) + ' ± ' + x.se.toFixed(2) : '—'}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  const tests = r.tests || [];
  $('#testTable').innerHTML = `<p class="note">${tests.filter(t => !t.exploratory).length} registered tests and ${tests.filter(t => t.exploratory).length} exploratory breakdowns on the validation split; return per dollar after costs, 95% interval from an event-clustered bootstrap. Exploratory rows do not count as evidence.</p>
    <div class="tablewrap"><table><thead><tr><th>Test</th><th>Rule</th><th class="num">Trades</th><th class="num">Return/$</th><th class="num">95% CI</th><th>Holm</th></tr></thead><tbody>${tests.map(t => `<tr><td>${esc(t.id)}</td><td>${esc(t.label)}</td><td class="num">${t.trades ?? ''}</td>
    <td class="num ${t.mean > 0 ? 'pos' : t.mean < 0 ? 'neg' : ''}">${t.mean != null ? pct(t.mean) : esc(t.note || '')}</td><td class="num">${t.lo != null ? pct(t.lo) + ' … ' + pct(t.hi) : ''}</td><td>${t.exploratory ? 'exploratory' : t.passes_holm === true ? '<span class="tag pass">pass</span>' : t.passes_holm === false ? '<span class="tag fail">fail</span>' : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
$('#hypChips').addEventListener('click', e => { const b = e.target.closest('[data-h]'); if (b) { hypFilter = b.dataset.h; renderResearch(); } });

function calChart(rows) {
  const H = ['1d', '1h', '10m'], COL = { '1d': 'var(--s1)', '1h': 'var(--s2)', '10m': 'var(--s3)' }, NAME = { '1d': '1 day before close', '1h': '1 hour before', '10m': '10 minutes before' };
  const data = H.map(h => ({ h, pts: rows.filter(r => r.split === 'val' && r.hname === h && r.n >= 20).map(r => ({ x: r.p, y: r.yr, n: r.n })).sort((a, b) => a.x - b.x) }));
  const W = 360, Ht = 300, m = { l: 36, r: 12, t: 10, b: 30 }, iw = W - m.l - m.r, ih = Ht - m.t - m.b;
  const X = v => m.l + v * iw, Y = v => m.t + (1 - v) * ih;
  const ticks = [0, .25, .5, .75, 1];
  let s = `<svg viewBox="0 0 ${W} ${Ht}" role="img" aria-label="Realized YES rate vs price by horizon"><g class="grid">${ticks.map(t => `<line x1="${X(0)}" x2="${X(1)}" y1="${Y(t)}" y2="${Y(t)}"/>`).join('')}</g>
    <g class="axis">${ticks.map(t => `<text x="${m.l - 6}" y="${Y(t) + 4}" text-anchor="end">${t * 100}%</text><text x="${X(t)}" y="${Ht - 10}" text-anchor="middle">${t * 100}¢</text>`).join('')}</g>
    <line x1="${X(0)}" y1="${Y(0)}" x2="${X(1)}" y2="${Y(1)}" stroke="var(--ref)" stroke-width="1.5" stroke-dasharray="4 4"/>`;
  for (const d of data) if (d.pts.length) s += `<polyline fill="none" stroke="${COL[d.h]}" stroke-width="2" stroke-linejoin="round" points="${d.pts.map(p => X(p.x) + ',' + Y(p.y)).join(' ')}"/>` + d.pts.map(p => `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="2.5" fill="${COL[d.h]}"/>`).join('');
  s += `<rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent" class="hit"/></svg>`;
  $('#calChart').innerHTML = `<div class="legend">${data.map(d => `<span><i style="background:${COL[d.h]}"></i>${NAME[d.h]}</span>`).join('')}<span><i style="background:var(--ref)"></i>perfect calibration</span></div>${s}<div class="tip"></div>`;
  const svg = $('#calChart svg'), tip = $('#calChart .tip');
  svg.addEventListener('pointermove', e => {
    const b = svg.getBoundingClientRect(), x = ((e.clientX - b.left) / b.width * W - m.l) / iw;
    if (x < 0 || x > 1) { tip.style.display = 'none'; return; }
    const lines = data.map(d => { const p = d.pts.reduce((a, q) => !a || Math.abs(q.x - x) < Math.abs(a.x - x) ? q : a, null); return p ? `${NAME[d.h]}: price ${cents(p.x)} → realized ${(p.y * 100).toFixed(1)}% (${Math.round(p.n)} events)` : ''; }).filter(Boolean);
    tip.innerHTML = lines.map(esc).join('<br>'); tip.style.display = 'block';
    tip.style.left = Math.min(e.clientX - b.left + 10, b.width - tip.offsetWidth - 4) + 'px'; tip.style.top = (e.clientY - b.top + 10) + 'px';
  });
  svg.addEventListener('pointerleave', () => { tip.style.display = 'none'; });
  $('#calTable').innerHTML = `<details><summary class="small muted">Table view</summary><div class="tablewrap"><table><thead><tr><th>Horizon</th><th class="num">Mean price</th><th class="num">Realized</th><th class="num">Events</th></tr></thead><tbody>${data.flatMap(d => d.pts.map(p => `<tr><td>${NAME[d.h]}</td><td class="num">${cents(p.x)}</td><td class="num">${(p.y * 100).toFixed(1)}%</td><td class="num">${Math.round(p.n)}</td></tr>`)).join('')}</tbody></table></div></details>`;
}

// ---------- Twins ----------
async function renderTwins() {
  const d = await api('/api/twins');
  const rows = d.twins.slice().sort((a, b) => (b.kq && b.pq ? 1 : 0) - (a.kq && a.pq ? 1 : 0));
  $('#twinTable').innerHTML = rows.length ? `<div class="tablewrap"><table><thead><tr><th>Match</th><th>Confidence</th><th class="num">Kalshi bid/ask</th><th class="num">PM bid/ask</th><th class="num">Mid gap</th></tr></thead><tbody>${rows.map(t => {
    const km = t.kq && t.kq.yb && t.kq.ya ? (t.kq.yb + t.kq.ya) / 2 : null, pm = t.pq && t.pq.bid && t.pq.ask ? (t.pq.bid + t.pq.ask) / 2 : null;
    return `<tr><td>${esc(t.note)}<div class="small muted">${esc(t.k)} · ${esc(t.pm)}${t.inverted ? ' (PM short side)' : ''}</div></td><td><span class="tag ${t.confidence === 'rules-checked' ? 'pass' : ''}">${esc(t.confidence)}</span></td>
    <td class="num">${t.kq ? cents(t.kq.yb) + ' / ' + cents(t.kq.ya) : '—'}</td><td class="num">${t.pq ? cents(t.pq.bid) + ' / ' + cents(t.pq.ask) : '—'}</td><td class="num">${km != null && pm != null ? cents(pm - km) : '—'}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="empty">No matched pairs yet. Matching runs every 10 minutes.</div>';
}

// ---------- Auto ----------
async function renderAuto() {
  const [d, a] = await Promise.all([api('/api/paper'), api('/api/audit')]);
  $('#liveNote').innerHTML = `<b>Live trading: off.</b> <span class="small">${esc(d.liveTrading.reason)} Every strategy runs in paper mode against fresh order books under the limits below, and every order attempt is logged.</span>`;
  const L = d.limits;
  $('#limitsForm').innerHTML = `<div class="kill"><div><b>Kill switch</b><div class="small muted">${L.killSwitch ? 'ON: no new orders of any kind' : 'off'}</div></div><button type="button" id="killBtn" class="${L.killSwitch ? 'ghost' : 'danger'}">${L.killSwitch ? 'Release' : 'Stop all'}</button></div>
    <label>Per order ($)<input type="number" step="0.5" min="0" name="perOrderUsd" value="${L.perOrderUsd}"></label>
    <label>Daily loss ($)<input type="number" step="1" min="0" name="dailyLossUsd" value="${L.dailyLossUsd}"></label>
    <label>Total exposure ($)<input type="number" step="1" min="0" name="exposureUsd" value="${L.exposureUsd}"></label>
    <label>Orders per hour<input type="number" step="1" min="0" name="maxOrdersPerHour" value="${L.maxOrdersPerHour}"></label>
    <div class="row" style="grid-column:1/-1"><button type="submit">Save limits</button><span class="small muted">Now: exposure ${usd(d.risk.exposureUsd)}; today ${usd(d.risk.todayPnlUsd)} (settled ${usd(d.risk.settledTodayUsd)}, open positions at the bid ${usd(d.risk.openMarksUsd)}); ${d.risk.ordersLastHour} orders in the last hour</span><span id="limitsMsg" class="small"></span></div>`;
  $('#killBtn').onclick = async () => { try { await api('/api/admin/limits', { method: 'POST', body: { killSwitch: !L.killSwitch } }); renderAuto(); } catch (e) { $('#limitsMsg').textContent = e.message; } };
  $('#stratList').innerHTML = `<div class="cards">${d.strategies.map(s => `<div class="card"><div><span class="tag">${esc(s.sig)}</span><span class="muted small">${esc(s.id)}</span></div>
    <div class="grid3"><label>Mode<select data-strat="${esc(s.id)}" data-field="mode">${['off', 'paper'].map(m => `<option${m === s.mode ? ' selected' : ''}>${m}</option>`).join('')}<option disabled>live (needs trading key + approval)</option></select></label>
    <label>Max contracts<input type="number" min="1" max="1000" value="${s.max_contracts}" data-strat="${esc(s.id)}" data-field="max_contracts"></label>
    <label>Max days to close<input type="number" min="0.01" step="1" value="${s.max_days}" data-strat="${esc(s.id)}" data-field="max_days"></label></div></div>`).join('')}</div>`;
  const tot = d.totals || [];
  $('#paperTotals').innerHTML = tot.length ? `<div class="tablewrap"><table><thead><tr><th>Strategy</th><th class="num">Fills</th><th class="num">Open</th><th class="num">Cost</th><th class="num">Settled P&L</th></tr></thead><tbody>${tot.map(t => `<tr><td>${esc(t.strategy)}</td><td class="num">${t.n}</td><td class="num">${t.open}</td><td class="num">${usd(t.cost)}</td><td class="num ${t.pnl > 0 ? 'pos' : t.pnl < 0 ? 'neg' : ''}">${usd(t.pnl)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No paper fills yet.</div>';
  $('#orderLog').innerHTML = d.orders.length ? `<div class="tablewrap"><table><thead><tr><th>When</th><th>Strategy</th><th>Leg</th><th>Status</th><th class="num">Fill</th><th>Why</th></tr></thead><tbody>${d.orders.map(o => `<tr><td>${ago(o.ts)}</td><td>${esc(o.strategy)}</td><td>${esc(o.side?.toUpperCase())} ${esc(o.market)}<div class="small muted">${venueName(o.venue)} · limit ${cents(o.limit_px)} · ${o.latency_ms} ms</div></td><td>${esc(o.status)}</td><td class="num">${o.fill_qty ? o.fill_qty + ' @ ' + cents(o.fill_px) : '—'}</td><td class="small">${esc(o.reason || '')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No orders yet.</div>';
  $('#auditLog').innerHTML = `<div class="tablewrap"><table><tbody>${a.rows.slice(0, 60).map(r => `<tr><td class="small">${ago(r.ts)}</td><td class="small">${esc(r.kind)}</td><td class="small">${esc(r.msg)}</td></tr>`).join('')}</tbody></table></div>`;
}
$('#limitsForm').addEventListener('submit', async e => {
  e.preventDefault(); const f = new FormData(e.target); const body = Object.fromEntries([...f.entries()].map(([k, v]) => [k, Number(v)]));
  try { await api('/api/admin/limits', { method: 'POST', body }); $('#limitsMsg').textContent = 'Saved.'; renderAuto(); } catch (err) { $('#limitsMsg').textContent = err.message; }
});
$('#stratList').addEventListener('change', async e => {
  const el = e.target.closest('[data-strat]'); if (!el) return;
  try { await api('/api/admin/strategy', { method: 'POST', body: { id: el.dataset.strat, [el.dataset.field]: el.value } }); renderAuto(); } catch (err) { alert(err.message); renderAuto(); }
});
$('#tokenForm').addEventListener('submit', async e => {
  e.preventDefault(); store.set('adminToken', $('#tokenInput').value.trim()); $('#tokenInput').value = '';
  try { await api('/api/admin/check'); $('#tokenState').textContent = 'Token accepted.'; } catch (err) { $('#tokenState').textContent = err.message; }
});

// ---------- status ----------
async function status() {
  try {
    const s = await api('/api/status');
    const fresh = x => x && Date.now() / 1000 - x < 300;
    const ok = fresh(s.kalshi?.hotAt) && fresh(s.pmus?.quotesAt) && fresh(s.core?.tickAt);
    $('#health').className = 'dot ' + (ok ? 'ok' : fresh(s.core?.tickAt) ? 'mid' : 'bad');
    $('#build').textContent = s.buildN ? 'build ' + s.buildN : '';
    $('#foot').textContent = `Kalshi: ${s.kalshi?.hotCount ?? '—'} markets near close, ${s.kalshi?.universeEvents ?? '—'} open events scanned ${ago(s.kalshi?.universeAt)}, tape ${s.kalshi?.tapeTotal ?? 0} trades. Polymarket US: ${s.pmus?.catalogCount ?? '—'} active markets, ${s.pmus?.quotes ?? 0} quotes polled. Ledger: ${s.core?.emissions?.n ?? 0} emissions.`;
  } catch (e) { $('#health').className = 'dot bad'; $('#foot').textContent = 'Status unavailable: ' + e.message; }
}
async function refresh() {
  try { if (tab === 'now') await renderNow(); else if (tab === 'signals') await renderSignals(); else if (tab === 'research') await renderResearch(); else if (tab === 'twins') await renderTwins(); else if (tab === 'auto') await renderAuto(); }
  catch (e) { const v = document.getElementById(tab); v.insertAdjacentHTML('afterbegin', `<div class="empty">Could not load: ${esc(e.message)}</div>`); }
}
show(tab); status();
setInterval(() => { status(); if (tab !== 'auto' && tab !== 'research') refresh(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { status(); refresh(); } });
