import type { GameResult, Listing, Question, Quiz, QuizSummary, Submission, TemplatePreview } from '#lib/types.ts';
import { WRITE_RETRY, retryUnavailable } from '../retry';
import { call, uuid } from './client';

export interface QuizContent {
	title: string;
	questions: Question[];
}

export class LibraryService {
	constructor(private readonly baseUrl: string) {}

	async quizzes(token: string): Promise<QuizSummary[]> {
		return call(this.baseUrl, '/quizzes', { token });
	}

	async createQuiz(token: string, quiz: QuizContent): Promise<Quiz> {
		return call(this.baseUrl, '/quizzes', { method: 'POST', token, body: quiz });
	}

	async quiz(token: string, id: string): Promise<Quiz> {
		return call(this.baseUrl, `/quizzes/${uuid(id)}`, { token });
	}

	async saveQuiz(token: string, id: string, quiz: QuizContent): Promise<Quiz> {
		const path = `/quizzes/${uuid(id)}`;
		return retryUnavailable(WRITE_RETRY, () => call(this.baseUrl, path, { method: 'PUT', token, body: quiz }));
	}

	async deleteQuiz(token: string, id: string): Promise<void> {
		return call(this.baseUrl, `/quizzes/${uuid(id)}`, { method: 'DELETE', token });
	}

	/** Repeatable, because the submission ID identifies the attempt. */
	async publish(token: string, quizId: string, submissionId: string, description: string): Promise<void> {
		const path = `/quizzes/${uuid(quizId)}/publish`;
		const body = { submissionId: uuid(submissionId), description };
		return retryUnavailable(WRITE_RETRY, () => call(this.baseUrl, path, { method: 'POST', token, body }));
	}

	async submissions(token: string): Promise<Submission[]> {
		return call(this.baseUrl, '/submissions', { token });
	}

	async templates(search: string): Promise<Listing[]> {
		return call(this.baseUrl, search ? `/templates?q=${encodeURIComponent(search)}` : '/templates');
	}

	async template(id: string): Promise<TemplatePreview> {
		return call(this.baseUrl, `/templates/${uuid(id)}`);
	}

	async copyTemplate(token: string, id: string): Promise<Quiz> {
		return call(this.baseUrl, `/templates/${uuid(id)}/copy`, { method: 'POST', token });
	}

	async rate(token: string, id: string, stars: number): Promise<void> {
		const path = `/templates/${uuid(id)}/rating`;
		return retryUnavailable(WRITE_RETRY, () => call(this.baseUrl, path, { method: 'PUT', token, body: { stars } }));
	}

	async reviewQueue(token: string): Promise<Submission[]> {
		return call(this.baseUrl, '/moderation', { token });
	}

	async approve(token: string, id: string): Promise<void> {
		return this.review(token, id, { decision: 'approve' });
	}

	async reject(token: string, id: string, reason: string): Promise<void> {
		return this.review(token, id, { decision: 'reject', reason });
	}

	async results(token: string): Promise<GameResult[]> {
		return call(this.baseUrl, '/results', { token });
	}

	private async review(token: string, id: string, body: object): Promise<void> {
		return call(this.baseUrl, `/moderation/${uuid(id)}`, { method: 'POST', token, body });
	}
}
