/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

const BYTE_UNITS = [ 'B', 'KB', 'MB', 'GB', 'TB' ];

/** Formats a byte count as a short human readable string. e.g. `1.5 MB` */
export function formatBytes(bytes: number) {
	let size = Math.max(0, bytes);
	let unitIndex = 0;

	while (size >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
		size /= 1024;
		unitIndex++;
	}

	const precision = size >= 10 || unitIndex === 0 ? 0 : 1;
	return `${size.toFixed(precision)} ${BYTE_UNITS[unitIndex]}`;
}

export interface DurationParts {
	hours: number;
	minutes: number;
	seconds: number;
}

/** Splits a duration in seconds into whole hours, minutes, and seconds. */
export function getDurationParts(totalSeconds: number): DurationParts {
	const rounded = Math.max(0, Math.round(totalSeconds));

	return {
		hours: Math.floor(rounded / 3600),
		minutes: Math.floor((rounded % 3600) / 60),
		seconds: rounded % 60
	};
}
