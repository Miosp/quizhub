const SUMMARY_FILE = __ENV.SUMMARY_FILE || '/tmp/summary.json';

/** Writes the summary that the entry point uploads. */
export function handleSummary(data) {
  const checks = data.metrics.checks ? data.metrics.checks.values : { passes: 0, fails: 0 };
  const duration = data.metrics.http_req_duration ? data.metrics.http_req_duration.values : {};
  return {
    [SUMMARY_FILE]: JSON.stringify(data),
    stdout: `checks passed ${checks.passes}, failed ${checks.fails}, p95 ${Math.round(duration['p(95)'] || 0)} ms\n`,
  };
}
