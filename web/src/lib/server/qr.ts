import { encode } from 'uqr';

const BORDER_MODULES = 3;

export interface QrCode {
	path: string;
	size: number;
}

export function qrCode(text: string): QrCode {
	const { data, size } = encode(text, { border: BORDER_MODULES });
	let path = '';
	data.forEach((row, y) =>
		row.forEach((dark, x) => {
			if (dark) path += `M${x} ${y}h1v1h-1z`;
		})
	);
	return { path, size };
}
