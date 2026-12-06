import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE_URL, ORIGIN_HEADERS, positiveInteger } from '../lib/settings.js';
import { countZone } from '../lib/zones.js';

export { handleSummary } from '../lib/results.js';

const VISITORS = positiveInteger('VISITORS', 50);
const MINUTES = positiveInteger('MINUTES', 5);
const SEARCHES = ['', '?q=space', '?q=history', '?q=quiz'];
const TEMPLATE_LINK = /href="\/marketplace\/([0-9a-f-]{36})"/g;
/** Every copy counts against the quiz limit of the host, so only a few visitors copy. */
const COPY_SHARE = 0.02;
const SESSION_COOKIE = '__Host-quizhub-session';

export const options = {
  scenarios: {
    marketplace: { executor: 'constant-vus', vus: VISITORS, duration: `${MINUTES}m`, gracefulStop: '15s' },
  },
  thresholds: { checks: ['rate>0.99'] },
};

const pick = (items) => items[Math.floor(Math.random() * items.length)];

/** Copying needs a signed-in host; without HOST_SESSION the visitors only browse. */
const copy = (templateId) => {
  const response = http.post(`${BASE_URL}/marketplace/${templateId}?/copy`, {}, {
    headers: ORIGIN_HEADERS,
    cookies: { [SESSION_COOKIE]: __ENV.HOST_SESSION },
    redirects: 0,
    responseCallback: http.expectedStatuses(200, 303, 409),
    tags: { name: 'copy' },
  });
  check(response, { 'copy is accepted or over the limit': ({ status }) => status === 303 || status === 409 });
};

export default function () {
  const list = countZone(http.get(`${BASE_URL}/marketplace${pick(SEARCHES)}`, { tags: { name: 'browse' } }));
  check(list, { 'browse answers 200': ({ status }) => status === 200 });
  const templates = [...String(list.body).matchAll(TEMPLATE_LINK)].map(([, id]) => id);
  sleep(1 + Math.random());
  if (templates.length === 0) return;

  const templateId = pick(templates);
  const detail = http.get(`${BASE_URL}/marketplace/${templateId}`, { tags: { name: 'template' } });
  check(detail, { 'template answers 200': ({ status }) => status === 200 });
  if (__ENV.HOST_SESSION && Math.random() < COPY_SHARE) copy(templateId);
  sleep(1 + Math.random() * 2);
}
