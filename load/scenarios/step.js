import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL, positiveInteger } from '../lib/settings.js';
import { countZone } from '../lib/zones.js';

export { handleSummary } from '../lib/results.js';

const STEPS = 6;
const STEP_DURATION = '1m';
const RATE_PER_STEP = positiveInteger('RATE_PER_STEP', 50);
const MAX_VUS = positiveInteger('MAX_VUS', 500);

/** Requests per second grow step by step until the capacity of the running tasks is reached. */
export const options = {
  scenarios: {
    step: {
      executor: 'ramping-arrival-rate',
      startRate: RATE_PER_STEP,
      timeUnit: '1s',
      preAllocatedVUs: 50,
      maxVUs: MAX_VUS,
      stages: Array.from({ length: STEPS }, (_, step) => [
        { target: RATE_PER_STEP * (step + 1), duration: '0s' },
        { target: RATE_PER_STEP * (step + 1), duration: STEP_DURATION },
      ]).flat(),
      gracefulStop: '15s',
    },
  },
};

export default function () {
  const response = countZone(http.get(`${BASE_URL}/`, { timeout: '10s' }));
  check(response, { 'answers 200': ({ status }) => status === 200 });
}
