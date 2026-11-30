/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { formatBytes, getDurationParts } from '../format';

describe('formatBytes', () => {
	it('should format bytes without decimals', () => {
		expect(formatBytes(0)).toBe('0 B');
		expect(formatBytes(512)).toBe('512 B');
	});

	it('should use one decimal for small values of larger units', () => {
		expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
		expect(formatBytes(2048)).toBe('2.0 KB');
	});

	it('should drop decimals for values of 10 or more', () => {
		expect(formatBytes(12.4 * 1024 * 1024 * 1024)).toBe('12 GB');
	});

	it('should cap at the largest unit', () => {
		expect(formatBytes(2048 * 1024 ** 4)).toBe('2048 TB');
	});

	it('should treat negative values as zero', () => {
		expect(formatBytes(-10)).toBe('0 B');
	});
});

describe('getDurationParts', () => {
	it('should split seconds into parts', () => {
		expect(getDurationParts(45)).toEqual({ hours: 0, minutes: 0, seconds: 45 });
		expect(getDurationParts(125)).toEqual({ hours: 0, minutes: 2, seconds: 5 });
		expect(getDurationParts(3 * 3600 + 7 * 60 + 9)).toEqual({ hours: 3, minutes: 7, seconds: 9 });
	});

	it('should round fractional seconds', () => {
		expect(getDurationParts(59.6)).toEqual({ hours: 0, minutes: 1, seconds: 0 });
	});

	it('should treat negative values as zero', () => {
		expect(getDurationParts(-5)).toEqual({ hours: 0, minutes: 0, seconds: 0 });
	});
});
