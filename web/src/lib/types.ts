/** Shapes of the service APIs. */

export type Phase = 'lobby' | 'open' | 'closed' | 'finished' | 'aborted';

export interface Question {
	text: string;
	imageKey?: string | null;
	options: string[];
	correctOption: number;
}

export interface GameView {
	id: string;
	title: string;
	phase: Phase;
	playerCount: number;
	maxPlayers: number;
	questionIndex: number;
	questionCount: number;
	phaseEndsAt: number;
	serverTime: number;
	question: {
		text: string;
		imageKey: string | null;
		options: string[];
		/** Null until the question is closed. */
		correctOption: number | null;
	} | null;
}

export interface PlayerState {
	game: GameView;
	nickname: string;
	score: number;
	answeredOption: number | null;
	pollIntervalMs: number;
}

export interface LeaderboardRow {
	nickname: string;
	score: number;
}

export interface HostState {
	game: GameView;
	pin: string;
	prepared: boolean;
	/** Absent in older versions of the service. */
	startRequested?: boolean;
	answerCount: number;
	distribution: number[] | null;
	leaderboard: LeaderboardRow[];
}

export interface PinView {
	gameId: string;
	title: string;
	phase: Phase;
}

export interface QuizSummary {
	id: string;
	title: string;
	questionCount: number;
	sourceTemplateId: string | null;
	updatedAt: string;
}

export interface Quiz {
	id: string;
	title: string;
	questions: Question[];
	sourceTemplateId: string | null;
	updatedAt: string;
}

export interface Listing {
	id: string;
	authorName: string;
	title: string;
	description: string;
	questionCount: number;
	copyCount: number;
	timesPlayed: number;
	correctRate: number | null;
	averageStars: number | null;
}

export interface TemplatePreview {
	id: string;
	authorName: string;
	title: string;
	description: string;
	questions: { text: string; imageKey: string | null; options: string[] }[];
}

export interface Submission {
	id: string;
	authorName: string;
	title: string;
	description: string;
	questions: Question[];
	status: 'pending' | 'in_review' | 'published' | 'rejected';
	rejectReason: string | null;
	submittedAt: string;
	publishedAt: string | null;
	copyCount: number;
	timesPlayed: number;
}

export interface GameResult {
	gameId: string;
	title: string;
	playerCount: number;
	questions: { text: string; answers: number; correct: number }[];
	finishedAt: string;
}

export interface Profile {
	id: string;
	displayName: string;
	plan: string;
	createdAt: string;
}

export interface Plan {
	plan: string;
	limits: { max_players: number; max_quizzes: number; publish_per_month: number };
}

/** Result of a read that may hit a paused database. */
export type Loaded<T> = { state: 'ready'; data: T } | { state: 'waking' };

/** Result of a read that was too slow to wait for; the page shows without it and the data follows. */
export type Deferred<T> = Loaded<T> | { state: 'loading'; later: Promise<Loaded<T>> };
