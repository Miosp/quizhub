/** Address of the web service, normally the internal load balancer. */
export const BASE_URL = (__ENV.BASE_URL || '').replace(/\/+$/, '');

/** Origin of the public site, which the web service expects on every state-changing request. */
const PUBLIC_ORIGIN = __ENV.PUBLIC_ORIGIN || BASE_URL;

export const ORIGIN_HEADERS = { Origin: PUBLIC_ORIGIN };

export const positiveInteger = (name, fallback) => {
  const value = Number(__ENV[name] || fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
};

export const required = (name) => {
  if (!__ENV[name]) throw new Error(`${name} is required for this scenario`);
  return __ENV[name];
};

if (!BASE_URL) throw new Error('BASE_URL is required');
