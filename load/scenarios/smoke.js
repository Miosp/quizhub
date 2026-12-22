import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE_URL } from '../lib/settings.js';
import { countZone } from '../lib/zones.js';

export { handleSummary } from '../lib/results.js';

const ITERATIONS = 5;
const REQUEST_TIMEOUT_SECONDS = 30;
const WAKE_LIMIT_SECONDS = 90;
const WAKE_POLL_SECONDS = 5;
/** The page answers 200 without the database too, but then it lists no template. */
const TEMPLATE_LINK = /href="\/marketplace\/[0-9a-f-]{36}"/;
/** No PIN starts with a zero. The page answers 200 while `game` is down, so only 404 proves that `game` looked. */
const UNUSED_PIN_PATH = '/join/000000';
const EXPECTED_STATUSES = { '/health': 200, '/': 200, '/marketplace': 200, [UNUSED_PIN_PATH]: 404 };

const request = (path) =>
  countZone(http.get(`${BASE_URL}${path}`, { timeout: `${REQUEST_TIMEOUT_SECONDS}s`, tags: { name: path } }));

const listsTemplates = () => TEMPLATE_LINK.test(request('/marketplace').body);

export const options = {
  scenarios: {
    smoke: { executor: 'shared-iterations', vus: 1, iterations: ITERATIONS, maxDuration: '2m' },
  },
  setupTimeout: `${WAKE_LIMIT_SECONDS + WAKE_POLL_SECONDS + REQUEST_TIMEOUT_SECONDS}s`,
  thresholds: { checks: ['rate==1'] },
};

/** A paused database needs up to 30 seconds to resume. */
export function setup() {
  const deadline = Date.now() + WAKE_LIMIT_SECONDS * 1000;
  let listed = listsTemplates();
  while (!listed && Date.now() < deadline) {
    sleep(WAKE_POLL_SECONDS);
    listed = listsTemplates();
  }
  check(listed, { '/marketplace lists templates': (found) => found });
}

export default function () {
  for (const [path, expected] of Object.entries(EXPECTED_STATUSES)) {
    check(request(path), { [`${path} answers ${expected}`]: ({ status }) => status === expected });
  }
}
