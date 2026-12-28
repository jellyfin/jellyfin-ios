/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */
import * as WebBrowser from 'expo-web-browser';

import Colors from '../../constants/Colors';
import { openBrowser } from '../WebBrowser';

jest.mock('expo-web-browser');

describe('WebBrowser', () => {
	describe('openBrowser()', () => {
		beforeEach(() => {
			jest.resetModules();
			jest.clearAllMocks();
		});

		it('should call WebBrowser.openBrowserAsync with default options', async () => {
			WebBrowser.openBrowserAsync.mockResolvedValue('success');

			await openBrowser('https://foobar');

			expect(WebBrowser.openBrowserAsync.mock.calls).toHaveLength(1);
			expect(WebBrowser.openBrowserAsync.mock.calls[0][0]).toBe('https://foobar/');
			expect(WebBrowser.openBrowserAsync.mock.calls[0][1].toolbarColor).toBe(Colors.blackish);
			expect(WebBrowser.openBrowserAsync.mock.calls[0][1].controlsColor).toBe(Colors.blue);
		});

		it.each([ '/sso/OIDC/start/authelia', 'https://', 'mailto:help@example.com' ])(
			'should not open unsupported URL %s', async (url) => {
				await openBrowser(url);

				expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
			}
		);

		it('should call dismiss reopen when already presented', async () => {
			WebBrowser.openBrowserAsync.mockRejectedValueOnce(new Error('Another WebBrowser is already being presented.'));
			WebBrowser.openBrowserAsync.mockResolvedValue('success');

			await openBrowser('https://foobar');

			expect(WebBrowser.dismissBrowser.mock.calls).toHaveLength(1);
			expect(WebBrowser.openBrowserAsync.mock.calls).toHaveLength(2);
		});

		it('should catch errors reopening the browser', async () => {
			const retryError = new Error('reopen failed');
			const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
			WebBrowser.openBrowserAsync
				.mockRejectedValueOnce(new Error('Another WebBrowser is already being presented.'))
				.mockRejectedValueOnce(retryError);

			try {
				await expect(openBrowser('https://foobar')).resolves.toBeUndefined();

				expect(WebBrowser.dismissBrowser.mock.calls).toHaveLength(1);
				expect(WebBrowser.openBrowserAsync.mock.calls).toHaveLength(2);
				expect(warn).toHaveBeenCalledTimes(1);
				expect(warn).toHaveBeenCalledWith('Could not dismiss and reopen browser', retryError);
			} finally {
				warn.mockRestore();
			}
		});

		it('should catch errors dismissing the browser', async () => {
			WebBrowser.dismissBrowser.mockImplementation(() => {
				throw new Error('fail');
			});
			WebBrowser.openBrowserAsync.mockRejectedValue(new Error('Another WebBrowser is already being presented.'));

			await openBrowser('https://foobar');

			expect(WebBrowser.dismissBrowser.mock.calls).toHaveLength(1);
			expect(WebBrowser.openBrowserAsync.mock.calls).toHaveLength(1);
		});

		it('should not retry on other errors', async () => {
			WebBrowser.openBrowserAsync.mockRejectedValue('fail');

			await openBrowser('https://foobar');

			expect(WebBrowser.openBrowserAsync.mock.calls).toHaveLength(1);
		});
	});
});
