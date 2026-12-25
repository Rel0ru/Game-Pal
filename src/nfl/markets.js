// Kalshi NFL markets -> what they ask. Kinds and lines match research/prices.py.
import { num, isoToS } from '../lib/util.js';
import { nameKey } from './priors.js';
export const PROPS = { KXNFLTD: 'TD', KXNFLRSHYDS: 'RUYD', KXNFLRECYDS: 'REYD', KXNFLREC: 'REC', KXNFLRRYDS: 'RRYD', KXNFLPASSYDS: 'PAYD', KXNFLPASSTDS: 'PATD', KXNFLPASSATT: 'PATT', KXNFLPASSCOMP: 'PCMP', KXNFLRSHATT: 'CAR' };
export const GAMES = { KXNFLGAME: 'MARGIN', KXNFLSPREAD: 'MARGIN', KXNFLTOTAL: 'TOTAL', KXNFLTEAMTOTAL: 'TTOT' };
export const KINDS = { ...PROPS, ...GAMES };
export const isGameKind = k => k === 'MARGIN' || k === 'TOTAL' || k === 'TTOT';
export const NOUN = { TD: 'touchdowns', RUYD: 'rushing yards', REYD: 'receiving yards', REC: 'receptions', RRYD: 'rushing + receiving yards', PAYD: 'passing yards', PATD: 'passing touchdowns', PATT: 'pass attempts', PCMP: 'completions', CAR: 'carries' };

// The noun for a count: 1 carry, 2 carries
export const noun = (kind, n) => (n === 1 ? NOUN[kind].replace(/ies$/, 'y').replace(/s$/, '') : NOUN[kind]);

// "KXNFLTD-26DEC20DALLAR" -> {key, date, away, home}. Team codes are two or three letters, so the split is resolved
// against the game's known teams by the caller.
export const gameKey = ticker => ticker.split('-')[1] || '';

export function parseMarket(m, game) {
  const [series, key, suffix = ''] = m.ticker.split('-'), kind = KINDS[series]; if (!kind || key !== game.key) return null;
  const team = suffix.startsWith(game.home) ? game.home : suffix.startsWith(game.away) ? game.away : null, floor = num(m.floor_strike);
  const o = { t: m.ticker, event: m.event_ticker, series, kind, team, title: m.title || '', sub: m.yes_sub_title || '' };
  if (isGameKind(kind)) {
    o.line = series === 'KXNFLGAME' ? 0.5 : floor; if (o.line == null || (kind !== 'TOTAL' && !team)) return null;
    return o;
  }
  const i = o.sub.lastIndexOf(':'), name = (i > 0 ? o.sub.slice(0, i) : o.sub).trim();
  if (floor == null || !team || !name || /D\/ST/.test(name)) return null;
  o.line = floor + 0.5; o.name = name; o.pk = `${team}|${nameKey(name)}`;
  return Number.isInteger(o.line) && o.line > 0 ? o : null;
}
export function quote(m) {
  return { yb: num(m.yes_bid_dollars) || 0, ya: num(m.yes_ask_dollars) || 0, yas: num(m.yes_ask_size_fp) || 0, ybs: num(m.yes_bid_size_fp) || 0, status: m.status, result: m.result || '', close: isoToS(m.close_time) };
}
// Plain-English label: "Dak Prescott 20+ rushing yards", "Dallas wins by over 7.5 points"
export const label = m => (m.name ? `${m.name} ${m.line}+ ${NOUN[m.kind]}` : m.title.replace(/\?$/, '')).replace('1+ touchdowns', 'to score a touchdown').replace('1+ passing touchdowns', '1+ passing touchdown');
