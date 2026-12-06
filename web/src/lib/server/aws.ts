/** AWS calls run inside page requests, so they fail quickly rather than block the page. */
export const AWS_CLIENT_OPTIONS = {
	maxAttempts: 2,
	requestHandler: { connectionTimeout: 1000, requestTimeout: 4000, throwOnRequestTimeout: true }
};
