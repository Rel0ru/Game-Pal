// One test alert of each kind, sent once to the phones signed up when a new batch id ships. There is no public way to trigger
// it: anyone can reach the site, so a test button would let strangers buzz the owner's phone. New batch: change BATCH.
import { trialNote } from './nfl/words.js';
const BATCH = 'kinds-1';
export const SAMPLES = [
  { title: 'Price: test alert', body: 'A real one looks like this: Javonte Williams 55+ rushing + receiving yards, YES at 79¢. Real chance about 83%, with what he has and still needs.' },
  { title: 'Trial: test alert', body: `A real one looks like this: ${trialNote({ team: 'GB', qb: 'Jordan Love', yards: 72, passes: 11, n: 13, expected: 8, low: { line: 225, ask: 0.84 }, line: 'GB 7, PIT 3, 1st 1:57' }).body}` },
  { title: 'Goal line: test alert', body: 'A real one lists the plays:\nQ2 11:19: Javonte Williams, no gain from the 1\nQ2 10:36: Dak Prescott, touchdown from the 1' },
];
export async function testAlerts(core) {
  const done = core.getMeta('tests', {}); if (done.batch === BATCH) return;
  if (!core.sql.exec('SELECT 1 FROM subs LIMIT 1').toArray().length) return;
  core.setMeta('tests', { batch: BATCH, at: Date.now(), sent: null });      // claimed first, so a crash can never send twice
  const sent = {}; for (const s of SAMPLES) sent[s.title] = await core.push({ ...s, url: 'https://game-pal.reloru.workers.dev', tag: `test|${s.title}` });
  core.setMeta('tests', { batch: BATCH, at: Date.now(), sent });
}
