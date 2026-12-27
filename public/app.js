const $ = s => document.querySelector(s), main = $('#main');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = p => (p == null ? '–' : `${Math.round(p * 100)}%`), x = p => (p == null ? '–' : `${p.toFixed(2)}x`);
const when = (t, o = { weekday: 'short', hour: 'numeric', minute: '2-digit' }) => new Date(t * 1000).toLocaleString([], o);
const get = async p => { const r = await fetch(p, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error(r.status); return r.json(); };
let tab = 'live', timer = 0, turn = 0, okAt = 0, pressed = 0, build;
const empty = (h, p) => `<div class="card"><h3>${h}</h3><p class="dim">${p}</p></div>`;

// ---- alerts ----
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true, ios = /iPhone|iPad/.test(navigator.userAgent);
async function alertsCard() {
  if (ios && !standalone()) return `<div class="card"><h3>Turn on alerts</h3><ol><li>Tap the Share button, then <b>Add to Home Screen</b>.</li><li>Open Game-Pal from your Home Screen.</li><li>Tap <b>Turn on alerts</b>.</li></ol></div>`;
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) return empty('Alerts aren’t available here', 'This browser can’t receive notifications.');
  const reg = await navigator.serviceWorker.register('/sw.js'), sub = await reg.pushManager.getSubscription();
  if (sub && Notification.permission === 'granted') return '';
  if (Notification.permission === 'denied') return empty('Notifications are blocked', 'Allow them for Game-Pal in Settings, then come back.');
  return `<div class="card score"><div><h3>Get alerts on this device</h3></div><button class="btn" id="on">Turn on alerts</button></div>`;
}
async function turnOn(btn) {
  btn.disabled = true; btn.textContent = 'Turning on…';
  try {
    if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications weren’t allowed.');
    const reg = await navigator.serviceWorker.ready, { key } = await get('/api/push/key'), raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), x => x.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
    const r = await fetch('/api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sub) });
    if (!r.ok) { await sub.unsubscribe(); throw new Error('The test alert didn’t go through. Try again.'); }
    $('#setup').innerHTML = '';
  } catch (e) { btn.disabled = false; btn.textContent = 'Turn on alerts'; btn.closest('.card').insertAdjacentHTML('beforeend', `<p class="miss" role="alert">${esc(e.message)}</p>`); }
}

// ---- live ----
// Cards are updated in place, never rebuilt, and hold still while a finger is down, so a tap always opens the bet it landed on.
function drawCards(box, cards) {
  if (Date.now() - pressed < 3000) return; const old = new Map([...box.children].map(el => [el.dataset.id, el]));
  cards.forEach((k, i) => {
    let el = old.get(k.id); old.delete(k.id);
    if (!el) {
      el = document.createElement('a'); el.className = `bet ${k.side}`; el.dataset.id = k.id; el.href = k.url; el.target = '_blank'; el.rel = 'noopener';
      el.innerHTML = `<span class="row"><span class="who"><b>${esc(k.name)}</b>${esc(k.stat)}</span><strong class="side">${k.side.toUpperCase()}</strong></span><span class="run"><b class="cur"></b><i><i></i></i><b>${k.line}</b></span><span class="row end"><span><b class="big chance"></b> to hit</span><span>pays <b class="big pays"></b></span></span>`;
    }
    const put = (q, v) => { const n = el.querySelector(q); if (n.textContent !== v) n.textContent = v; };
    put('.cur', String(k.cur)); put('.chance', pct(k.chance)); put('.pays', x(k.pays)); el.querySelector('i i').style.width = `${Math.min(1, Math.max(0, k.cur / k.line)) * 100}%`;
    el.setAttribute('aria-label', `${k.name} ${k.stat}, ${k.side.toUpperCase()}, ${pct(k.chance)} to hit, pays ${x(k.pays)}. Has ${k.cur} of ${k.line}. Opens Kalshi.`);
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
  });
  for (const el of old.values()) el.remove();
}
const say = t => { if ($('#status').textContent !== t) $('#status').textContent = t; };
const fill = (q, h) => { const n = $(q); if (n.dataset.h !== h) { n.innerHTML = h; n.dataset.h = h; } };
async function live(mine) {
  const d = await get('/api/live'); if (!mine()) return; if (!d.cards) throw new Error('not ready'); if (build !== undefined && build !== d.build) return location.reload(); build = d.build; okAt = Date.now();      // a new version is out: load it
  const n = d.live.length, stuck = n && d.now - d.tickAt > 60;
  if (!$('#cards')) { main.innerHTML = '<div id="cards"></div><div id="rest"></div><div id="setup"></div>'; alertsCard().then(h => { if ($('#setup')) { $('#setup').innerHTML = h; $('#on')?.addEventListener('click', e => turnOn(e.target)); } }).catch(() => {}); }
  say(stuck ? 'Updates stopped' : d.feed ? `No live stats: ${d.feed}` : n === 1 ? `${d.live[0].away} at ${d.live[0].home}` : n ? `${n} games live` : 'No game on');
  drawCards($('#cards'), d.cards);
  fill('#rest', $('#cards').children.length ? '' : n ? `<p class="none">${d.live.every(g => !g.ok) ? 'On hold until the live stats agree' : 'Nothing good right now'}</p>`
    : d.next.length ? `<h2>Coming up</h2><div class="card"><table><tbody>${d.next.map(g => `<tr><td>${esc(g.away)} at ${esc(g.home)}</td><td>${when(g.start)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="none">No games scheduled</p>');
}

// ---- record ----
const result = f => (f.hit === 1 ? '<span class="hit">Hit</span>' : f.hit === 0 ? '<span class="miss">Missed</span>' : '');
const trialCard = r => `<div class="card"><h3>${esc(r.player)}${r.line ? ` ${r.line}+ passing yards` : ''}</h3><p class="dim">${esc(r.team)} threw on ${r.passes} of its first ${r.plays} plays; about ${Math.round(r.expected)} is normal. He had ${r.yards} yards. ${esc(r.state)}.${r.final == null ? '' : ` He finished with ${r.final}.`}</p>
  <p>${r.line ? `YES at ${x(r.pays)}${r.chance ? `, said ${pct(r.chance)}` : ''}${r.hit == null ? '' : `: ${result(r)}`}` : 'No low line was on offer'}</p><p class="dim">${when(r.ts, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p></div>`;
const noticeCard = n => `<div class="card"><h3>${esc(n.title.replace(/^Goal line( update)?: /, ''))}</h3><p class="dim">${when(n.ts, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. ${esc(n.line)}</p><ul>${n.plays.map(p => `<li>${esc(p)}</li>`).join('')}</ul></div>`;
const cal = rows => `<table><thead><tr><th>Game-Pal said</th><th>Times</th><th>Kalshi said</th><th>Hit</th></tr></thead><tbody>${rows.map(r => `<tr><td class="nw">${r.b * 10}–${r.b * 10 + 10}%</td><td>${r.n.toLocaleString()}</td><td>${pct(r.price ?? r.ask)}</td><td><b>${pct(r.hit)}</b></td></tr>`).join('')}</tbody></table>`;
const tally = (name, a) => (a.done ? `<p><b>${name}:</b> ${a.done} settled. Kalshi’s prices said ${pct(a.ask)}, Game-Pal said ${pct(a.chance)}, and <b>${pct(a.hits / a.done)}</b> hit.</p>` : '');
const entry = f => `<li><div><b>${esc(f.label)}</b><span class="dim">${when(f.ts, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. ${esc(f.state.line)}</span><span>${f.side.toUpperCase()} at ${x(f.pays)}${f.pays60 ? `, ${x(f.pays60)} a minute later` : ''}. Said ${pct(f.chance)}${f.alert_ts ? ', alert sent' : ''}.</span></div><span>${result(f) || '<span class="dim">Open</span>'}${f.final == null ? '' : `<span class="dim">Final: ${f.final}</span>`}</span></li>`;
async function record(mine) {
  const [d, bt, tr] = await Promise.all([get('/api/record'), get('/backtest.json'), get('/trial.json')]), a = d.all; if (mine()) say(`${a.n || 0} flags logged, ${a.done || 0} settled`);
  let h = `<h2>Price alerts and flags</h2>` + (a.done ? `<div class="card">${tally('Alerts', d.alerts)}${tally('All flags', a)}${cal(d.buckets)}</div>` : empty('No settled flags yet', 'Each flag is logged when it fires and scored when Kalshi settles the market.'));
  h += `<h2>Trial: pass-heavy starts</h2>${d.trials.map(trialCard).join('') || empty('None yet', 'One or two a week are expected. Each is scored when Kalshi settles it.')}<div class="card"><p>Past pass-heavy starts, by the chance Kalshi’s price gave the quarterback’s passing-yards line. The last column is every other quarterback at the same point.</p><table><thead><tr><th>Kalshi said</th><th>QBs</th><th>Hit</th><th>Others hit</th></tr></thead><tbody>${tr.bands.map(r => `<tr><td class="nw">${esc(r.band)}</td><td>${r.qbs}</td><td><b>${pct(r.hit)}</b></td><td>${pct(r.other)}</td></tr>`).join('')}</tbody></table><p class="dim">${tr.qbs} quarterbacks in all, so one bad week would move these a lot. The same quarterback appears in several rows.</p></div>`;
  if (d.notices.length) h += `<h2>Goal line</h2>${d.notices.map(noticeCard).join('')}`;
  if (d.checks.length) h += `<h2>Every price, flagged or not</h2><div class="card"><p class="dim">All markets at the end of the 1st quarter, halftime and the end of the 3rd.</p>${cal(d.checks)}</div>`;
  if (d.flags.length) h += `<h2>Log</h2><ul class="card log">${d.flags.map(entry).join('')}</ul>`;
  h += `<h2>Price alerts on past prices</h2><div class="card"><p>What the same alert rule would have done with real Kalshi prices, buying one minute after each alert.</p><div class="scroll"><table><thead><tr><th></th><th>Bets</th><th>Kalshi said</th><th>Game-Pal said</th><th>Hit</th></tr></thead><tbody>${bt.rows.map(r => `<tr><td>${esc(r.name)}</td><td>${r.n.toLocaleString()}</td><td>${pct(r.ask)}</td><td>${pct(r.chance)}</td><td><b>${pct(r.hit)}</b></td></tr>`).join('')}</tbody></table></div><p class="dim">Several lines on one player often hit or miss together, so expect long streaks both ways.</p></div>`;
  return h;
}
const HOW = ['During games it reads the box score, score and clock every 12 seconds and compares every player prop on Kalshi with what happened to players in the same spot since 2013.',
  'Where history and the price disagree, the price is usually closer. So the chance shown combines the two, and counts only half of the gap that’s left, which is the share that held up in testing.',
  'A card goes up on Live when that gap has held for a full minute, and comes down when the price stops being good. Live shows the five most likely to hit, one per player and stat. You also get an alert when the gap is large, or moderate at halftime, when there’s time to act.',
  '<b>Pays</b> is the multiple on Kalshi’s order screen: the price now plus Kalshi’s fee.',
  'Quarterback rushing leans on history more than any other stat.',
  '<b>Trial</b> alerts fire when a team throws far more than it normally would in the 1st quarter. They name one of the quarterback’s lower passing-yards lines. Promising in testing, not proven.',
  '<b>Goal line</b> notices fire when a runner is stopped inside the 5 and the quarterback runs in the team’s next carry there, through the 3rd quarter. You get an update if he runs in the next one too. They list the plays and carry no odds. Past ones are on Record.',
  'Winner, spread and total bets are never shown. History added nothing to those prices in testing.',
  'No new card goes up while ESPN and Kalshi disagree on the score, clock or player’s stats, or while a player is hurt.'];
async function how(mine) {
  const s = await get('/api/status'); if (mine()) say(s.st.errors.length ? `Last problem: ${s.st.errors[0].where}, ${when(Date.parse(s.st.errors[0].at) / 1000)}` : 'Running normally');
  return `<h2>What it does</h2><div class="card"><ul>${HOW.map(x => `<li>${x}</li>`).join('')}</ul></div><h2>System</h2><div class="card"><table><tbody>
    <tr><td>Last check</td><td>${s.st.tickAt ? when(s.st.tickAt) : 'No game yet'}</td></tr><tr><td>Player data through</td><td>${esc(s.priorsBuilt || '–')}</td></tr><tr><td>Model</td><td>${esc(s.model || '–')}</td></tr><tr><td>Devices with alerts</td><td>${s.subs}</td></tr><tr><td>Version</td><td>${esc((s.build || 'dev').slice(0, 7))}</td></tr></tbody></table></div>`;
}
const drop = () => { if (tab === 'live' && Date.now() - okAt > 10_000) main.innerHTML = ''; };      // never leave old prices on screen
async function render() {
  clearTimeout(timer); const t = tab, my = ++turn, mine = () => my === turn;
  try { if (t === 'live') await live(mine); else { const h = await { record, how }[t](mine); if (mine()) main.innerHTML = h; } }
  catch { if (mine()) { drop(); if (!main.innerHTML) { main.innerHTML = '<p class="none">Can’t reach Game-Pal. Trying again.</p>'; say(''); } } }
  if (mine() && !document.hidden) timer = setTimeout(render, t === 'live' ? 3000 : 60_000);
}
main.addEventListener('pointerdown', () => { pressed = Date.now(); }); for (const e of ['pointerup', 'pointercancel']) addEventListener(e, () => setTimeout(() => { pressed = 0; }, 50));
document.querySelector('nav').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; tab = b.dataset.tab; document.querySelectorAll('nav button').forEach(n => n.removeAttribute('aria-current')); b.setAttribute('aria-current', 'page'); main.innerHTML = ''; say(''); render(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(timer); else { drop(); render(); } });
render();
