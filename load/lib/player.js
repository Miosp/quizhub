import http from 'k6/http';
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, FORM_HEADERS, ORIGIN_HEADERS } from './settings.js';
import { countZone } from './zones.js';

const OK = 200;
const ACCEPTED = 202;
const SEE_OTHER = 303;
const CONFLICT = 409;
const RETRYABLE = [429, 502, 503, 504];
const MAX_ATTEMPTS = 8;
const MAX_BACKOFF_SECONDS = 4;

export const joins = new Counter('joins');
export const rejectedJoins = new Counter('rejected_joins');
export const failedJoins = new Counter('failed_joins');

/** A full game is a correct answer, not a failed request. */
const joinResponses = http.expectedStatuses(OK, SEE_OTHER, CONFLICT);

/** Joining again is idempotent, so a busy server is asked again. */
const retryWhileBusy = (request) => {
  for (let attempt = 1; ; attempt += 1) {
    const response = request();
    if (!RETRYABLE.includes(response.status) && response.status !== 0) return response;
    if (attempt === MAX_ATTEMPTS) return response;
    sleep(Math.random() * Math.min(MAX_BACKOFF_SECONDS, 2 ** (attempt - 2)));
  }
};

/** Joins a game by its PIN and returns the game ID, or null when the game is full. */
export const join = (pin, nickname) => {
  const url = `${BASE_URL}/join/${pin}`;
  // Sets the guest cookie, which makes every retry the same player.
  retryWhileBusy(() => http.get(url, { tags: { name: 'join page' } }));
  const response = retryWhileBusy(() =>
    http.post(url, { nickname }, {
      headers: FORM_HEADERS,
      redirects: 0,
      responseCallback: joinResponses,
      tags: { name: 'join' },
    }),
  );
  countZone(response);
  if (response.status === SEE_OTHER) {
    joins.add(1);
    return response.headers.Location.split('/').pop();
  }
  (response.status === CONFLICT ? rejectedJoins : failedJoins).add(1);
  return null;
};

export const playerState = (gameId) => {
  const response = countZone(http.get(`${BASE_URL}/api/play/${gameId}`, { tags: { name: 'poll' } }));
  return response.status === OK ? response.json() : null;
};

export const answer = (gameId, questionIndex, option) => {
  const body = JSON.stringify({ questionIndex, option });
  const response = http.post(`${BASE_URL}/api/play/${gameId}/answers`, body, {
    headers: { ...ORIGIN_HEADERS, 'Content-Type': 'application/json' },
    responseCallback: http.expectedStatuses(ACCEPTED, CONFLICT),
    tags: { name: 'answer' },
  });
  return response.status === ACCEPTED;
};
