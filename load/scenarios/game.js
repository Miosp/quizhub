import exec from 'k6/execution';
import { sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';
import { answer, join, playerState } from '../lib/player.js';
import { positiveInteger, required } from '../lib/settings.js';

export { handleSummary } from '../lib/results.js';

const PLAYERS = positiveInteger('PLAYERS', 100);
const MAX_MINUTES = positiveInteger('MAX_MINUTES', 20);
const RAMP_UP_SECONDS = positiveInteger('RAMP_UP_SECONDS', 10);
const DEFAULT_POLL_MS = 1000;
/** Players think before they answer, but stay inside the window. */
const MAX_THINK_SHARE = 0.7;
const FINAL_PHASES = ['finished', 'aborted'];

const answersInTime = new Rate('answers_in_time');
const answerDelay = new Trend('answer_delay', true);

export const options = {
  scenarios: {
    game: {
      executor: 'per-vu-iterations',
      vus: PLAYERS,
      iterations: 1,
      maxDuration: `${MAX_MINUTES}m`,
      gracefulStop: '15s',
    },
  },
  thresholds: {
    answers_in_time: ['rate>0.99'],
    failed_joins: ['count==0'],
    // A bot that cannot poll never sees the question, so it has no late answer to count. A few failed polls are
    // fine while tasks stop, because the next poll follows right away.
    'http_req_failed{name:poll}': ['rate<0.01'],
  },
};

const pin = required('GAME_PIN');

export default function () {
  sleep(Math.random() * RAMP_UP_SECONDS);
  const gameId = join(pin, `bot ${exec.vu.idInTest}`);
  if (!gameId) return;

  let answered = -1;
  for (;;) {
    const state = playerState(gameId);
    const game = state && state.game;
    if (game && FINAL_PHASES.includes(game.phase)) return;
    if (game && game.phase === 'open' && game.question && game.questionIndex !== answered) {
      answered = game.questionIndex;
      const remaining = game.phaseEndsAt - game.serverTime;
      sleep((Math.random() * MAX_THINK_SHARE * Math.max(remaining, 0)) / 1000);
      const started = Date.now();
      const option = Math.floor(Math.random() * game.question.options.length);
      answersInTime.add(answer(gameId, answered, option));
      answerDelay.add(Date.now() - started);
    }
    sleep(((state && state.pollIntervalMs) || DEFAULT_POLL_MS) / 1000);
  }
}
