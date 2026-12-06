import { Counter } from 'k6/metrics';

const requestsPerZone = new Counter('requests_per_zone');

/** Counts which Availability Zone answered. */
export const countZone = (response) => {
  const zone = response.headers['X-Az'];
  if (zone) requestsPerZone.add(1, { zone });
  return response;
};
