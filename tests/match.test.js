import test from 'node:test';
import assert from 'node:assert/strict';
import { kalshiEventDate, matchGames, kalshi15mTicker, pmUpdownSlug, alignPm, etDate } from '../src/match.js';

test('event date parsing', () => {
  assert.equal(kalshiEventDate('KXNBAGAME-26DEC11SASBOS'), '2026-12-11');
  assert.equal(kalshiEventDate('KXFOO'), null);
});

test('game matching pairs teams and detects inversion', () => {
  const start = Date.parse('2026-12-12T00:30:00Z') / 1000;           // 7:30pm ET on Dec 11
  assert.equal(etDate(start), '2026-12-11');
  const pm = [{ slug: 'aec-nba-sa-bos-2026-12-11', start, sides: [
    { long: true, label: 'Spurs', team: { name: 'San Antonio Spurs', abbr: 'sa', alias: 'Spurs', safe: 'San Antonio Spurs' } },
    { long: false, label: 'Celtics', team: { name: 'Boston Celtics', abbr: 'bos', alias: 'Celtics', safe: 'Boston Celtics' } }] }];
  const k = [{ event: 'KXNBAGAME-26DEC11SASBOS', series: 'KXNBAGAME', date: '2026-12-11', teams: [
    { ticker: 'KXNBAGAME-26DEC11SASBOS-BOS', code: 'BOS', name: 'Boston' }, { ticker: 'KXNBAGAME-26DEC11SASBOS-SAS', code: 'SAS', name: 'San Antonio' }] }];
  const tw = matchGames(k, pm);
  assert.equal(tw.length, 2);
  const bos = tw.find(t => t.k.endsWith('-BOS')), sas = tw.find(t => t.k.endsWith('-SAS'));
  assert.equal(bos.inverted, true); assert.equal(sas.inverted, false); assert.equal(bos.confidence, 'rules-checked');
});

test('no match when teams differ', () => {
  const start = Date.parse('2026-12-12T00:30:00Z') / 1000;
  const pm = [{ slug: 'aec-nba-mil-mem-2026-12-11', start, sides: [
    { long: true, label: 'Bucks', team: { name: 'Milwaukee Bucks', abbr: 'mil' } }, { long: false, label: 'Grizzlies', team: { name: 'Memphis Grizzlies', abbr: 'mem' } }] }];
  const k = [{ series: 'KXNBAGAME', date: '2026-12-11', teams: [{ ticker: 'a', code: 'BOS', name: 'Boston' }, { ticker: 'b', code: 'SAS', name: 'San Antonio' }] }];
  assert.equal(matchGames(k, pm).length, 0);
});

test('crypto window identifiers', () => {
  const close = Date.parse('2026-12-10T00:00:00Z') / 1000;   // 19:00 ET Dec 9
  assert.equal(kalshi15mTicker('btc', close), 'KXBTC15M-26DEC091900-00');
  assert.equal(pmUpdownSlug('btc', '15m', close - 900), 'cpc-btc-updown-15m-2026-12-09-2345z');
  assert.equal(pmUpdownSlug('eth', '15m', close - 900), 'cpceth-eth-updown-15m-2026-12-09-2345z');
});

test('alignPm inverts quotes', () => {
  assert.deepEqual(alignPm({ bid: 0.4, ask: 0.45, bs: 5, as: 7, last: 0.42 }, true), { bid: 0.55, ask: 0.6, bs: 7, as: 5, last: 0.58 });
});
