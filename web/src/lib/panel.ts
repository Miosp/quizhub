export type Panel<T> = { state: 'ready'; data: T } | { state: 'failed'; reason: string };
