// Cross-venue matching: which Kalshi market and which Polymarket US market pay on the same outcome.
// A twin is { k: kalshiTicker, pm: slug, inverted, family, confidence, note }: Kalshi YES pays when PM's long side
// pays (inverted=false) or when PM's short side pays (inverted=true). Only families whose settlement rules were
// compared are marked confidence 'rules-checked'; everything else is 'name-match' and kept out of arb signals.

// Kalshi game series -> Polymarket US league code, for sports where a game cannot end in a draw.
export const LEAGUES = {
  KXNBAGAME: 'nba', KXNHLGAME: 'nhl', KXNCAAMBGAME: 'cbb', KXNCAAWBGAME: 'wcbb', KXNFLGAME: 'nfl', KXNCAAFGAME: 'cfb',
  KXAHLGAME: 'ahl', KXEUROLEAGUEGAME: 'eurolg', KXCBAGAME: 'cba', KXKBLGAME: 'kbl', KXNBLGAME: 'nbl', KXACBGAME: 'acb',
  KXBSLGAME: 'bsl', KXLNBELITEGAME: 'lnb', KXABAGAME: 'aba', KXLKLGAME: 'lkl', KXCS2GAME: 'cs2', KXVALORANTGAME: 'valorant',
  KXDOTA2GAME: 'dota2', KXCODGAME: 'cod', KXGBLGAME: 'gbl', KXJBLEAGUEGAME: 'jpbl', KXSLBGAME: 'slb', KXGLGGAME: 'glg',
};
// Leagues whose game rules were read side by side on 2026-12-10 (Kalshi rules_primary/secondary vs the PM market
// description): both settle on the official winner including overtime (NHL: and shootout); basketball cannot tie.
// Residual difference: a game not started within 48 h settles at a "fair price" on Kalshi and at the "last fair market
// price" on PM, each determined by its own venue. NFL games can tie; they stay name-match only.
const RULES_CHECKED = new Set(['nba', 'nhl', 'cbb', 'wcbb']);

const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export const etDate = s => { const p = Object.fromEntries(ET.formatToParts(new Date(s * 1000)).map(x => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}`; };
const MON = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
// "KXNBAGAME-26DEC11SASBOS" -> "2026-12-11"
export function kalshiEventDate(eventTicker) {
  const m = /-(\d{2})([A-Z]{3})(\d{2})/.exec(eventTicker || '');
  return m && MON[m[2]] ? `20${m[1]}-${MON[m[2]]}-${m[3]}` : null;
}
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
// 'state' and 'st' are NOT stopwords: Kansas vs Kansas State, Michigan vs Michigan State must stay distinct.
const STOP = new Set(['the', 'of', 'fc', 'university', 'college']);
const toks = s => norm(s).split(' ').filter(w => w && !STOP.has(w));

// How well a Kalshi team (code from the ticker suffix, name from yes_sub_title) fits a PM side's team.
export function teamScore(k, side) {
  const t = side.team; if (!t) return 0;
  const code = norm(k.code), abbr = norm(t.abbr);
  let s = 0;
  if (code && abbr && code === abbr) s += 3;
  else if (code && abbr && (code.startsWith(abbr) || abbr.startsWith(code))) s += 1;
  const kn = toks(k.name), pn = new Set([...toks(t.name), ...toks(t.safe), ...toks(t.alias), ...toks(side.label)]);
  if (kn.length) { const hit = kn.filter(w => pn.has(w)).length; if (hit === kn.length) s += 3; else if (hit) s += 1; }
  return s;
}

// kalshiGames: [{event, series, date, teams: [{ticker, code, name}]}] (two teams each)
// pmGames: compact PM moneyline markets (two sides, team objects, start time)
export function matchGames(kalshiGames, pmGames) {
  const byKey = new Map();
  for (const p of pmGames) {
    const league = p.slug.split('-')[1];
    if (!p.start || p.sides.length !== 2) continue;
    const key = league + '|' + etDate(p.start);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  }
  const twins = [];
  for (const g of kalshiGames) {
    const league = LEAGUES[g.series]; if (!league || g.teams.length !== 2 || !g.date) continue;
    const cands = byKey.get(league + '|' + g.date) || [];
    let best = null, ambiguous = false;
    for (const p of cands) {
      // assignment: Kalshi team 0 -> PM side a, team 1 -> the other side. The winning assignment must beat the
      // flipped one by a clear margin, or a rivalry game (same city words) could map teams backwards.
      const sc = [false, true].map(flip => {
        const a = p.sides[flip ? 1 : 0], b = p.sides[flip ? 0 : 1];
        const s0 = teamScore(g.teams[0], a), s1 = teamScore(g.teams[1], b);
        return { p, flip, a, b, min: Math.min(s0, s1), score: Math.min(s0, s1) * 10 + s0 + s1 };
      }).sort((x, y) => y.score - x.score);
      if (sc[0].min < 3) continue;
      if (sc[0].score - sc[1].score < 8) { ambiguous = true; continue; }
      if (!best || sc[0].score > best.score) best = sc[0];
    }
    if (!best || (ambiguous && best.score < 60)) continue;
    const conf = RULES_CHECKED.has(league) ? 'rules-checked' : 'name-match';
    for (const [i, side] of [[0, best.a], [1, best.b]]) {
      twins.push({ k: g.teams[i].ticker, pm: best.p.slug, inverted: !side.long, family: 'game:' + league, confidence: conf,
        note: `${g.teams[i].name} ↔ ${side.team?.name || side.label}` });
    }
  }
  return twins;
}

// Crypto 15-minute windows: Kalshi KX{SYM}15M (YES if the 60-s BRTI-style average at close is >= the target set at
// window open) and PM {sym}-updown-15m (Up if >= priceToBeat; a tie goes Up). btc-window verified BTC targets
// match to the cent; other assets use the same index family but are not yet checked, so they are name-match.
const UPDOWN_PREFIX = { btc: 'cpc', eth: 'cpceth', sol: 'cpcsol', xrp: 'cpcxrp' };
export function pmUpdownSlug(sym, horizon, startS) {
  const d = new Date(startS * 1000), z = n => String(n).padStart(2, '0');
  return `${UPDOWN_PREFIX[sym]}-${sym}-updown-${horizon}-${d.getUTCFullYear()}-${z(d.getUTCMonth() + 1)}-${z(d.getUTCDate())}-${z(d.getUTCHours())}${z(d.getUTCMinutes())}z`;
}
const ETM = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function kalshi15mTicker(sym, closeS) {
  const p = Object.fromEntries(ETM.formatToParts(new Date(closeS * 1000)).map(x => [x.type, x.value]));
  return `KX${sym.toUpperCase()}15M-${p.year}${p.month.toUpperCase()}${p.day}${p.hour}${p.minute}-${p.minute}`;
}
export function cryptoTwins(nowS, syms = ['btc', 'eth', 'sol', 'xrp']) {
  const L = 900, start = Math.floor(nowS / L) * L, out = [];
  for (const sym of syms) for (const st of [start, start + L]) {
    out.push({ k: kalshi15mTicker(sym, st + L), pm: pmUpdownSlug(sym, '15m', st), inverted: false, family: 'updown15m:' + sym,
      confidence: sym === 'btc' ? 'rules-checked' : 'name-match', note: `${sym.toUpperCase()} 15m window ending ${new Date((st + L) * 1000).toISOString().slice(11, 16)}Z`, closeS: st + L });
  }
  return out;
}

// A PM quote expressed for the side that matches Kalshi YES.
export function alignPm(q, inverted) {
  if (!q) return null;
  if (!inverted) return q;
  return { ...q, bid: q.ask == null ? null : +(1 - q.ask).toFixed(4), ask: q.bid == null ? null : +(1 - q.bid).toFixed(4), bs: q.as, as: q.bs, last: q.last == null ? null : +(1 - q.last).toFixed(4) };
}
