const LOCALE = 'en-GB';
const dateTime = new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short' });

export function formatTime(value: string | number | Date | undefined | null): string {
	return value === undefined || value === null ? '-' : dateTime.format(new Date(value));
}

export function formatPercent(share: number): string {
	return `${Math.round(share * 100)} %`;
}

export function count(amount: number, noun: string, plural = `${noun}s`): string {
	return `${amount} ${amount === 1 ? noun : plural}`;
}
