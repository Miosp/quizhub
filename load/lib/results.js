const SUMMARY_FILE = __ENV.SUMMARY_FILE || '/tmp/summary.json';

/** Counters and rates that some scenarios record instead of checks. */
const scenarioLine = (metrics) => {
  const parts = [];
  for (const name of ['joins', 'rejected_joins', 'failed_joins']) {
    if (metrics[name]) parts.push(`${name} ${metrics[name].values.count}`);
  }
  const inTime = metrics.answers_in_time;
  if (inTime) parts.push(`answers in time ${inTime.values.passes}/${inTime.values.passes + inTime.values.fails}`);
  const polls = metrics['http_req_failed{name:poll}'];
  if (polls) parts.push(`failed polls ${polls.values.passes}/${polls.values.passes + polls.values.fails}`);
  return parts.length ? `${parts.join(', ')}\n` : '';
};

/** Writes the summary that the entry point uploads. */
export function handleSummary(data) {
  const checks = data.metrics.checks ? data.metrics.checks.values : { passes: 0, fails: 0 };
  const duration = data.metrics.http_req_duration ? data.metrics.http_req_duration.values : {};
  return {
    [SUMMARY_FILE]: JSON.stringify(data),
    stdout:
      `checks passed ${checks.passes}, failed ${checks.fails}, p95 ${Math.round(duration['p(95)'] || 0)} ms\n` +
      scenarioLine(data.metrics),
  };
}
