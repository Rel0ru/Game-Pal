// One test alert of each kind, sent once to the phones signed up when a new batch id ships. There is no public way to trigger
// it: anyone can reach the site, so a test button would let strangers buzz the owner's phone. New batch: change BATCH.
import { alertNote } from './nfl/cards.js';
import { trialNote } from './nfl/words.js';
const BATCH = 'kinds-1', m = (name, kind, line) => ({ name, kind, line });
const like = n => `A real one looks like this: ${n.title.replace(/^Trial: /, '')} ${n.body}`;
export const SAMPLES = [
  { title: 'Test alert', body: like(alertNote({ m: m('Woody Marks', 'RUYD', 60), side: 'yes', chance: 0.33, ask: 0.3 })) },
  { title: 'Trial: test alert', body: like(trialNote({ team: 'GB', low: { m: m('Jordan Love', 'PAYD', 225), chance: 0.84, ask: 0.83 } })) },
  { title: 'Goal line: test alert', body: 'A real one lists the plays:\nQ2 11:19: Javonte Williams, no gain from the 1\nQ2 10:36: Dak Prescott, touchdown from the 1' },
];
export async function testAlerts(core) {
  const done = core.getMeta('tests', {}); if (done.batch === BATCH) return;
  if (!core.sql.exec('SELECT 1 FROM subs LIMIT 1').toArray().length) return;
  core.setMeta('tests', { batch: BATCH, at: Date.now(), sent: null });      // claimed first, so a crash can never send twice
  const sent = {}; for (const s of SAMPLES) sent[s.title] = await core.push({ ...s, url: 'https://game-pal.reloru.workers.dev', tag: `test|${s.title}` });
  core.setMeta('tests', { batch: BATCH, at: Date.now(), sent });
}
