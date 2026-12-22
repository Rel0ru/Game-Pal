const $ = s => document.querySelector(s), main = $('#main');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const c = p => (p == null ? '–' : `${+(p * 100).toFixed(1)}¢`), pct = p => (p == null ? '–' : `${Math.round(p * 100)}%`);
const when = (t, o = { weekday: 'short', hour: 'numeric', minute: '2-digit' }) => new Date(t * 1000).toLocaleString([], o);
const url = (t, side) => { const [s, k] = t.split('-'); return `https://kalshi.com/markets/${s.toLowerCase()}/nfl/${`${s}-${k}`.toLowerCase()}?marketTicker=${t}&op_market_ticker=${t}&op_side=BUY&op_order_side=${side}&orderSide=${side}`; };
const get = async p => { const r = await fetch(p); if (!r.ok) throw new Error(r.status); return r.json(); };
let tab = 'live', timer = 0, open = new Set();
const empty = (h, p) => `<div class="card"><h3>${h}</h3><p class="dim">${p}</p></div>`;

// ---- alerts ----
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true, ios = /iPhone|iPad/.test(navigator.userAgent);
async function alertsCard() {
  if (ios && !standalone()) return `<div class="card"><h3>Turn on alerts</h3><ol><li>Tap the Share button, then <b>Add to Home Screen</b>.</li><li>Open Game-Pal from your Home Screen.</li><li>Tap <b>Turn on alerts</b>.</li></ol></div>`;
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) return empty('Alerts aren’t available here', 'This browser can’t receive notifications.');
  const reg = await navigator.serviceWorker.register('/sw.js'), sub = await reg.pushManager.getSubscription();
  if (sub && Notification.permission === 'granted') return '';
  if (Notification.permission === 'denied') return empty('Notifications are blocked', 'Allow them for Game-Pal in Settings, then come back.');
  return `<div class="card score"><div><h3>Get alerts on this device</h3><p class="dim">A notification when a live price looks wrong.</p></div><button class="btn" id="on">Turn on alerts</button></div>`;
}
async function turnOn(btn) {
  btn.disabled = true; btn.textContent = 'Turning on…';
  try {
    if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications weren’t allowed.');
    const reg = await navigator.serviceWorker.ready, { key } = await get('/api/push/key'), raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), x => x.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
    const r = await fetch('/api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sub) });
    if (!r.ok) { await sub.unsubscribe(); throw new Error('The test alert didn’t go through. Try again.'); }
    render();
  } catch (e) { btn.disabled = false; btn.textContent = 'Turn on alerts'; btn.closest('.card').insertAdjacentHTML('beforeend', `<p class="miss" role="alert">${esc(e.message)}</p>`); }
}

// ---- live ----
const result = f => (f.hit === 1 ? '<span class="hit">Hit</span>' : f.hit === 0 ? '<span class="miss">Missed</span>' : '');
const flagCard = (f, now) => `<div class="card flag"><div><h3>${esc(f.label)}</h3><p class="dim">${esc(f.state.why)} ${esc(f.state.line)}. Players in this spot ${f.side === 'yes' ? 'got there' : 'fell short'} ${pct(f.model)} of the time.</p></div><div class="nums"><b>${pct(f.chance)}</b><span>chance</span></div>
  <div class="buy"><span>${f.hit == null ? `Buy ${f.side.toUpperCase()} at ${c(f.ask)}${now ? `, now ${c(now)}` : ''}` : `${f.side.toUpperCase()} at ${c(f.ask)}: ${result(f)}`}<br><span class="dim">Flagged ${when(f.ts, { hour: 'numeric', minute: '2-digit' })}</span></span>${f.hit == null ? `<a class="btn" href="${esc(url(f.ticker, f.side))}" target="_blank" rel="noopener">Open on Kalshi</a>` : ''}</div></div>`;
const trialCard = r => `<div class="card flag"><div><h3>${esc(r.player)}${r.line ? ` ${r.line}+ passing yards` : ''}</h3><p class="dim">${esc(r.team)} threw on ${r.passes} of its first ${r.plays} plays; about ${Math.round(r.expected)} is normal. He had ${r.yards} yards. ${esc(r.state)}.</p></div>
  <div class="buy"><span>${r.line ? (r.hit == null ? `Low line: YES at ${c(r.ask)}` : `YES at ${c(r.ask)}: ${result(r)}`) : 'No low line was on offer'}<br><span class="dim">Trial, ${when(r.ts, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span></span>${r.line && r.hit == null ? `<a class="btn" href="${esc(url(r.ticker, 'yes'))}" target="_blank" rel="noopener">Open on Kalshi</a>` : ''}</div></div>`;
async function live() {
  const d = await get('/api/live'), keys = Object.keys(d.games), n = d.next[0];
  $('#status').textContent = keys.length ? `${keys.length} ${keys.length === 1 ? 'game' : 'games'} live, checked ${Math.max(0, d.now - d.tickAt)} s ago` : n ? `No game on. Next: ${n.away} at ${n.home}, ${when(n.start)}` : 'No games scheduled';
  let h = await alertsCard().catch(() => '');
  if (d.trials.length) h += `<h2>Trial: pass-heavy starts</h2>${d.trials.map(trialCard).join('')}`;
  if (d.notes.length) h += `<h2>Goal line</h2>${d.notes.map(n => `<div class="card"><h3>${esc(n.title.replace(/^Goal line( update)?: /, ''))}</h3><p class="dim">${esc(n.line)}. ${when(n.ts, { hour: 'numeric', minute: '2-digit' })}</p><ul>${n.plays.map(p => `<li>${esc(p)}</li>`).join('')}</ul></div>`).join('')}`;
  h += `<h2>Price alerts and flags</h2>${d.flags.length ? d.flags.map(f => { const r = f.hit == null && d.games[f.game]?.rows.find(x => x.t === f.ticker); return flagCard(f, r ? (f.side === 'yes' ? r.ya : 1 - r.yb) : null); }).join('') : empty('Nothing flagged', keys.length ? 'No price is far enough from its real chance right now.' : 'Flags appear here during games.')}`;
  const table = (rows, min) => `<table><thead><tr><th>Line</th><th>Ask</th><th>History</th><th>Chance</th></tr></thead><tbody>${rows.map(r => `<tr class="${min && r.gap >= min ? 'hi' : ''}"><td>${esc(r.l)}, ${r.side}${r.hurt ? ' <span class="dim">(hurt)</span>' : ''}</td><td>${c(r.ask)}</td><td>${r.pk ? pct(r.side === 'yes' ? r.p : 1 - r.p) : '–'}</td><td>${pct(r.ch)}</td></tr>`).join('')}</tbody></table>`;
  for (const k of keys) {
    const g = d.games[k]; h += `<h2>${esc(g.away)} at ${esc(g.home)}</h2><div class="card"><div class="score"><b>${esc(g.line || 'Starting')}</b><span class="dim">${g.paused ? `Flags on hold: ${esc(g.paused)}` : g.rows.length ? 'Widest gaps now' : ''}</span></div>
      ${g.rows.length ? table(g.rows.slice(0, 5), d.minGap) : ''}${g.rows.length > 5 ? `<details data-k="${esc(k)}" ${open.has(k) ? 'open' : ''}><summary>${g.rows.length - 5} more prices</summary>${table(g.rows.slice(5, 150), d.minGap)}</details>` : ''}</div>`;
  }
  if (!keys.length && d.next.length) h += `<h2>Coming up</h2><div class="card"><table><tbody>${d.next.map(g => `<tr><td>${esc(g.away)} at ${esc(g.home)}</td><td>${when(g.start)}</td></tr>`).join('')}</tbody></table></div>`;
  return h;
}

// ---- record ----
const cal = rows => `<table><thead><tr><th>Game-Pal said</th><th>Times</th><th>Price</th><th>Hit</th></tr></thead><tbody>${rows.map(r => `<tr><td class="nw">${r.b * 10}–${r.b * 10 + 10}%</td><td>${r.n.toLocaleString()}</td><td>${c(r.price ?? r.ask)}</td><td><b>${pct(r.hit)}</b></td></tr>`).join('')}</tbody></table>`;
const tally = (name, x) => (x.done ? `<p><b>${name}:</b> ${x.done} settled. Prices averaged ${c(x.ask)}, Game-Pal said ${pct(x.chance)}, and <b>${pct(x.hits / x.done)}</b> hit.</p>` : '');
const entry = f => `<li><div><b>${esc(f.label)}</b><span class="dim">${when(f.ts, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. ${esc(f.state.line)}</span><span>${f.side.toUpperCase()} at ${c(f.ask)}${f.ask60 ? `, ${c(f.ask60)} a minute later` : ''}. Said ${pct(f.chance)}${f.alert_ts ? ', alert sent' : ''}.</span></div><span>${result(f) || '<span class="dim">Open</span>'}</span></li>`;
async function record() {
  const [d, bt, tr] = await Promise.all([get('/api/record'), get('/backtest.json'), get('/trial.json')]), a = d.all; $('#status').textContent = `${a.n || 0} flags logged, ${a.done || 0} settled`;
  let h = `<h2>Live flags</h2>` + (a.done ? `<div class="card">${tally('Alerts', d.alerts)}${tally('All flags', a)}${cal(d.buckets)}</div>` : empty('No settled flags yet', 'Each flag is logged when it fires and scored when Kalshi settles the market.'));
  h = h.replace('<h2>Live flags</h2>', '<h2>Price alerts and flags</h2>') + `<h2>Trial: pass-heavy starts</h2>${d.trials.map(trialCard).join('') || empty('None yet', 'One or two a week are expected. Each is scored when Kalshi settles it.')}<div class="card"><p>Past pass-heavy starts, by how expensive the quarterback’s passing-yards line was. The last column is every other quarterback at the same point.</p><table><thead><tr><th>Line’s price</th><th>QBs</th><th>Hit</th><th>Others hit</th></tr></thead><tbody>${tr.bands.map(r => `<tr><td class="nw">${esc(r.band)}</td><td>${r.qbs}</td><td><b>${pct(r.hit)}</b></td><td>${pct(r.other)}</td></tr>`).join('')}</tbody></table><p class="dim">${tr.qbs} quarterbacks in all, so one bad week would move these a lot. The same quarterback appears in several rows.</p></div>`;
  if (d.checks.length) h += `<h2>Every price, flagged or not</h2><div class="card"><p class="dim">All markets at the end of the 1st quarter, halftime and the end of the 3rd.</p>${cal(d.checks)}</div>`;
  if (d.flags.length) h += `<h2>Log</h2><ul class="card log">${d.flags.map(entry).join('')}</ul>`;
  h += `<h2>Price alerts on past prices</h2><div class="card"><p>What the same alert rule would have done with real Kalshi prices, buying at the ask one minute after each alert.</p><div class="scroll"><table><thead><tr><th></th><th>Bets</th><th>Price</th><th>Said</th><th>Hit</th></tr></thead><tbody>${bt.rows.map(r => `<tr><td>${esc(r.name)}</td><td>${r.n.toLocaleString()}</td><td>${c(r.ask)}</td><td>${pct(r.chance)}</td><td><b>${pct(r.hit)}</b></td></tr>`).join('')}</tbody></table></div><p class="dim">Several lines on one player often hit or miss together, so expect long streaks both ways.</p></div>`;
  return h;
}
const HOW = ['During games it reads the box score, score and clock every 12 seconds and compares every player prop on Kalshi with what happened to players in the same spot since 2013.',
  'Where history and the price disagree, the price is usually closer. So the chance shown combines the two, and counts only half of the gap that’s left, which is the share that held up in testing.',
  '<b>Price</b> alerts: a price is listed when that gap has held for a full minute at a price you can buy. You get an alert when it is large, or moderate at halftime, when there’s time to act.',
  'Quarterback rushing leans on history more than any other stat.',
  '<b>Trial</b> alerts fire when a team throws far more than it normally would in the 1st quarter. They name one of the quarterback’s lower passing-yards lines. Promising in testing, not proven.',
  '<b>Goal line</b> notices fire when a runner is stopped inside the 5 and the quarterback runs in the team’s next carry there, through the 3rd quarter. You get an update if he runs in the next one too. They list the plays and carry no odds.',
  'Winner, spread and total prices are shown but never flagged. History added nothing to those prices in testing.',
  'Nothing is flagged while ESPN and Kalshi disagree on the score, clock or player’s stats, or while a player is hurt.'];
async function how() {
  const s = await get('/api/status'); $('#status').textContent = s.st.errors.length ? `Last problem: ${s.st.errors[0].where}, ${when(Date.parse(s.st.errors[0].at) / 1000)}` : 'Running normally';
  return `<h2>What it does</h2><div class="card"><ul>${HOW.map(x => `<li>${x}</li>`).join('')}</ul></div><h2>System</h2><div class="card"><table><tbody>
    <tr><td>Last check</td><td>${s.st.tickAt ? when(s.st.tickAt) : 'No game yet'}</td></tr><tr><td>Player data through</td><td>${esc(s.priorsBuilt || '–')}</td></tr><tr><td>Model</td><td>${esc(s.model || '–')}</td></tr><tr><td>Devices with alerts</td><td>${s.subs}</td></tr><tr><td>Version</td><td>${esc((s.build || 'dev').slice(0, 7))}</td></tr></tbody></table></div>`;
}
async function render() {
  clearTimeout(timer); const t = tab;
  try { const h = await { live, record, how }[t](); if (t === tab) { main.innerHTML = h; $('#on')?.addEventListener('click', e => turnOn(e.target)); } } catch { if (t === tab && !main.innerHTML) main.innerHTML = empty('Couldn’t load', 'Check your connection. Trying again shortly.'); }
  timer = setTimeout(render, tab === 'live' ? 12_000 : 60_000);
}
main.addEventListener('toggle', e => { const k = e.target.dataset?.k; if (k) e.target.open ? open.add(k) : open.delete(k); }, true);
document.querySelector('nav').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; tab = b.dataset.tab; document.querySelectorAll('nav button').forEach(x => x.toggleAttribute('aria-current', x === b)); $('nav [aria-current]').setAttribute('aria-current', 'page'); main.innerHTML = ''; render(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
render();
