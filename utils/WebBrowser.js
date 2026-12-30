/**
 * Copyright (c) 2025 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import * as WebBrowser from 'expo-web-browser';

import Colors from '../constants/Colors';

export async function openBrowser(url, options) {
	let destination;
	try {
		destination = new URL(url);
	} catch {
		return;
	}
	// SFSafariViewController throws a native exception for unsupported schemes.
	if (destination.protocol !== 'http:' && destination.protocol !== 'https:') return;

	const finalOptions = {
		toolbarColor: Colors.blackish,
		controlsColor: Colors.blue,
		...options
	};

	try {
		await WebBrowser.openBrowserAsync(destination.href, finalOptions);
	} catch (err) {
		// Workaround issue where swiping browser closed does not dismiss it.
		// https://github.com/expo/expo/issues/6918
		if (err.message === 'Another WebBrowser is already being presented.') {
			try {
				WebBrowser.dismissBrowser();
				return await WebBrowser.openBrowserAsync(destination.href, finalOptions);
			} catch (retryErr) {
				console.warn('Could not dismiss and reopen browser', retryErr);
			}
		} else {
			console.warn('Could not open browser', err);
		}
	}
}
