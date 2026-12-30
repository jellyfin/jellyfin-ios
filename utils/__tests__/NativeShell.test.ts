/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';
import { runInNewContext } from 'vm';

const script = readFileSync(resolve(__dirname, '../../assets/js/NativeShell.staticjs'), 'utf8');

function loadNativeShell() {
	const assign = jest.fn();
	const postExpoEvent = jest.fn();
	const window = {
		console: {},
		location: { origin: 'https://media.example.com', assign },
		NativeShell: {} as { openUrl: (url: string, target?: string) => void }
	};

	runInNewContext(script, {
		URL,
		document: { baseURI: 'https://media.example.com/jellyfin/web/' },
		postExpoEvent,
		window
	});

	return { openUrl: window.NativeShell.openUrl, assign, postExpoEvent };
}

describe('NativeShell.openUrl', () => {
	it.each([
		'/jellyfin/sso/OIDC/start/authelia',
		'../sso/OIDC/start/authelia',
		'https://media.example.com/jellyfin/sso/OIDC/start/authelia'
	])('navigates to same-origin URL %s within the WebView', input => {
		const { openUrl, assign, postExpoEvent } = loadNativeShell();

		openUrl(input);

		expect(assign).toHaveBeenCalledWith('https://media.example.com/jellyfin/sso/OIDC/start/authelia');
		expect(postExpoEvent).not.toHaveBeenCalled();
	});

	it('sends cross-origin links to the native browser as absolute URLs', () => {
		const { openUrl, assign, postExpoEvent } = loadNativeShell();

		openUrl('//example.com/help', '_blank');

		expect(postExpoEvent).toHaveBeenCalledWith('openUrl', { url: 'https://example.com/help', target: '_blank' });
		expect(assign).not.toHaveBeenCalled();
	});

	it.each([ '', 'https://', 'mailto:help@example.com' ])('ignores unsupported URL %s', input => {
		const { openUrl, assign, postExpoEvent } = loadNativeShell();

		openUrl(input);

		expect(assign).not.toHaveBeenCalled();
		expect(postExpoEvent).not.toHaveBeenCalled();
	});
});
