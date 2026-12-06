import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL } from '../lib/settings.js';
import { countZone } from '../lib/zones.js';

export { handleSummary } from '../lib/results.js';

const ITERATIONS = 5;

export const options = {
  scenarios: {
    smoke: { executor: 'shared-iterations', vus: 1, iterations: ITERATIONS, maxDuration: '2m' },
  },
  thresholds: { checks: ['rate==1'] },
};

/** A paused database needs up to 30 seconds to resume. */
export function setup() {
  http.get(`${BASE_URL}/marketplace`, { timeout: '60s' });
}

export default function () {
  for (const path of ['/health', '/', '/marketplace']) {
    const response = countZone(http.get(`${BASE_URL}${path}`, { timeout: '30s', tags: { name: path } }));
    check(response, { [`${path} answers 200`]: ({ status }) => status === 200 });
  }
}
