/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { ThemeProvider } from 'react-native-elements';

import '../../i18n';
import { useStores } from '../../hooks/useStores';
import { Tls } from '../../utils/Tls';
import CertificatesScreen, { getValidity } from '../CertificatesScreen';

// Button fails to render in some cases so it needs mocked
jest.mock('react-native-elements/dist/buttons/Button', () => 'Button');
jest.mock('@react-navigation/native', () => ({
	...jest.requireActual('@react-navigation/native'),
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [])
}));
jest.mock('../../hooks/useStores');

const mockServer = (urlString: string) => (useStores as jest.Mock).mockImplementation(() => ({
	rootStore: { set: jest.fn() },
	settingStore: { activeServer: 0 },
	serverStore: { servers: [{ urlString }] }
}));

describe('CertificatesScreen', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('should list the certificates of an https server', async () => {
		mockServer('https://jellyfin.example:8920/jellyfin/');
		jest.spyOn(Tls, 'getConfig').mockResolvedValue({
			ca: [{ subject: 'Test Root CA', sha256: '9a1db9b777367c8d58a337e3cde74c6e' }],
			client: null
		});

		const { getByText, unmount } = render(<ThemeProvider><CertificatesScreen /></ThemeProvider>);

		await waitFor(() => expect(getByText('Test Root CA')).toBeTruthy());
		expect(Tls.getConfig).toHaveBeenCalledWith('https://jellyfin.example:8920/jellyfin/');
		expect(getByText('Certificates for jellyfin.example:8920')).toBeTruthy();
		expect(getByText('SHA-256 9a:1d:b9:b7:77:36:7c:8d…')).toBeTruthy();
		expect(getByText('No client certificate')).toBeTruthy();
		act(unmount);
	});

	it('should explain that http servers cannot use certificates', () => {
		mockServer('http://jellyfin.example:8096/');
		const getConfig = jest.spyOn(Tls, 'getConfig');

		const { getByText, unmount } = render(<ThemeProvider><CertificatesScreen /></ThemeProvider>);

		expect(getByText('Certificates can only be used with https:// servers.')).toBeTruthy();
		expect(getConfig).not.toHaveBeenCalled();
		act(unmount);
	});

	describe('getValidity()', () => {
		const now = Date.parse('2026-06-01T00:00:00Z');

		it('should report expired and not yet valid certificates', () => {
			expect(getValidity({ sha256: '', subject: '', notBefore: '2020-01-01T00:00:00Z', notAfter: '2021-01-01T00:00:00Z' }, now))
				.toEqual({ key: 'tls.validity.expired', date: '2021-01-01T00:00:00Z', isValid: false });
			expect(getValidity({ sha256: '', subject: '', notBefore: '2027-01-01T00:00:00Z', notAfter: '2028-01-01T00:00:00Z' }, now))
				.toEqual({ key: 'tls.validity.notYet', date: '2027-01-01T00:00:00Z', isValid: false });
		});

		it('should report the end of a valid certificate', () => {
			expect(getValidity({ sha256: '', subject: '', notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-01-01T00:00:00Z' }, now))
				.toEqual({ key: 'tls.validity.until', date: '2027-01-01T00:00:00Z', isValid: true });
		});

		it('should return null without dates', () => {
			expect(getValidity({ sha256: '', subject: '' }, now)).toBeNull();
		});
	});
});
