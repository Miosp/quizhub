import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL, positiveInteger } from '../lib/settings.js';
import { countZone } from '../lib/zones.js';

export { handleSummary } from '../lib/results.js';

const RATE = positiveInteger('RATE', 100);
const MINUTES = positiveInteger('MINUTES', 20);
const PATHS = ['/', '/marketplace'];

/** Constant load, for example while tasks are stopped or the database fails over. */
export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: `${MINUTES}m`,
      preAllocatedVUs: RATE,
      maxVUs: RATE * 5,
      gracefulStop: '15s',
    },
  },
  thresholds: { http_req_failed: ['rate<0.01'], http_req_duration: ['p(95)<1000'] },
};

export default function () {
  const path = PATHS[Math.floor(Math.random() * PATHS.length)];
  const response = countZone(http.get(`${BASE_URL}${path}`, { timeout: '10s', tags: { name: path } }));
  check(response, { 'answers 200': ({ status }) => status === 200 });
}
