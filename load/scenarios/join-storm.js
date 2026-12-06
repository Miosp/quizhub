import exec from 'k6/execution';
import { join } from '../lib/player.js';
import { positiveInteger, required } from '../lib/settings.js';

export { handleSummary } from '../lib/results.js';

const BOTS = positiveInteger('BOTS', 1000);
const LIMIT = positiveInteger('LIMIT', 500);
const pin = required('GAME_PIN');

/** More bots than places join at once; exactly as many as there are places get in. */
export const options = {
  scenarios: {
    storm: {
      executor: 'per-vu-iterations',
      vus: BOTS,
      iterations: 1,
      maxDuration: '3m',
      gracefulStop: '15s',
    },
  },
  thresholds: {
    joins: [`count==${Math.min(BOTS, LIMIT)}`],
    rejected_joins: [`count==${Math.max(BOTS - LIMIT, 0)}`],
    failed_joins: ['count==0'],
  },
};

export default function () {
  join(pin, `bot ${exec.vu.idInTest}`);
}
