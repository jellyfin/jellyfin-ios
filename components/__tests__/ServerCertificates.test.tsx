/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { ThemeProvider } from 'react-native-elements';

import '../../i18n';
import ServerModel from '../../models/ServerModel';
import { useServerStore } from '../../stores/ServerStore';
import * as TlsModule from '../../utils/Tls';
import * as TlsPrompts from '../../utils/TlsPrompts';
import ServerCertificates from '../ServerCertificates';

// Button fails to render in some cases so it needs mocked
jest.mock('react-native-elements/dist/buttons/Button', () => 'Button');

const renderSection = (host: string, checkCount = 0) => render(
	<ThemeProvider>
		<ServerCertificates host={host} checkCount={checkCount} />
	</ThemeProvider>
);

const HOST = 'https://jellyfin.example:8920/jellyfin';

/** Certificate support with an empty configuration, returns the spies */
const mockTls = () => {
	jest.spyOn(TlsModule, 'isTlsSupported').mockReturnValue(true);
	return {
		getConfig: jest.spyOn(TlsModule.Tls, 'getConfig').mockResolvedValue({ ca: [], client: null }),
		snapshot: jest.spyOn(TlsModule.Tls, 'snapshot').mockResolvedValue({ token: 'before' }),
		restore: jest.spyOn(TlsModule.Tls, 'restore').mockResolvedValue(undefined)
	};
};

const setServers = (servers: ServerModel[]) => useServerStore.setState({ servers });

describe('ServerCertificates', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('should not render without certificate support', () => {
		const { queryByTestId } = renderSection('https://jellyfin.example');
		expect(queryByTestId('server-certificates')).toBeNull();
	});

	it('should show the certificates of an https server', async () => {
		jest.spyOn(TlsModule, 'isTlsSupported').mockReturnValue(true);
		const getConfig = jest.spyOn(TlsModule.Tls, 'getConfig').mockResolvedValue({
			ca: [{ subject: 'Test Root CA', sha256: '00' }],
			client: null
		});

		const { getByText, findByText } = renderSection('https://jellyfin.example:8920/jellyfin');
		fireEvent.press(getByText('Certificates'));

		expect(await findByText('For jellyfin.example:8920:')).toBeTruthy();
		expect(await findByText('Trusted CA: Test Root CA')).toBeTruthy();
		await waitFor(() => expect(getConfig).toHaveBeenCalledWith('https://jellyfin.example:8920/jellyfin'));
	});

	it('should not use a partly typed numeric host', () => {
		jest.spyOn(TlsModule, 'isTlsSupported').mockReturnValue(true);
		const { getByText } = renderSection('https://12');
		fireEvent.press(getByText('Certificates'));
		expect(getByText('Enter the https:// address of the server first.')).toBeTruthy();
	});

	it('should ask for an https address', () => {
		jest.spyOn(TlsModule, 'isTlsSupported').mockReturnValue(true);
		const getConfig = jest.spyOn(TlsModule.Tls, 'getConfig');

		const { getByText } = renderSection('jellyfin.example');
		fireEvent.press(getByText('Certificates'));

		expect(getByText('Enter the https:// address of the server first.')).toBeTruthy();
		expect(getConfig).not.toHaveBeenCalled();
	});

	describe('drafts', () => {
		beforeEach(() => setServers([]));

		it('should not offer to remove a cancelled import', async () => {
			mockTls();
			jest.spyOn(TlsPrompts, 'importCaCertificate').mockResolvedValue(false);

			const { getByText, UNSAFE_getByProps, UNSAFE_queryByProps } = renderSection(HOST);
			fireEvent.press(getByText('Certificates'));
			fireEvent.press(UNSAFE_getByProps({ title: 'Import CA Certificate…' }));

			await waitFor(() => expect(TlsPrompts.importCaCertificate).toHaveBeenCalled());
			await waitFor(() => expect(UNSAFE_queryByProps({ title: 'Remove' })).toBeNull());
		});

		it('should undo an import when no server was added', async () => {
			const { restore } = mockTls();
			jest.spyOn(TlsPrompts, 'importCaCertificate').mockResolvedValue(true);

			const { getByText, UNSAFE_getByProps, unmount } = renderSection(HOST);
			fireEvent.press(getByText('Certificates'));
			fireEvent.press(UNSAFE_getByProps({ title: 'Import CA Certificate…' }));
			await waitFor(() => expect(UNSAFE_getByProps({ title: 'Remove' })).toBeTruthy());

			unmount();
			await waitFor(() => expect(restore).toHaveBeenCalledWith(HOST, { token: 'before' }));
		});

		it('should undo an import for the address of a server that existed before', async () => {
			setServers([ new ServerModel('old', new URL(HOST)) ]);
			const { restore } = mockTls();
			jest.spyOn(TlsPrompts, 'importCaCertificate').mockResolvedValue(true);

			const { getByText, UNSAFE_getByProps, unmount } = renderSection(HOST);
			fireEvent.press(getByText('Certificates'));
			fireEvent.press(UNSAFE_getByProps({ title: 'Import CA Certificate…' }));
			await waitFor(() => expect(UNSAFE_getByProps({ title: 'Remove' })).toBeTruthy());

			unmount();
			await waitFor(() => expect(restore).toHaveBeenCalled());
		});

		it('should keep an import when the server was added', async () => {
			const { restore } = mockTls();
			jest.spyOn(TlsPrompts, 'importCaCertificate').mockResolvedValue(true);

			const { getByText, UNSAFE_getByProps, unmount } = renderSection(HOST);
			fireEvent.press(getByText('Certificates'));
			fireEvent.press(UNSAFE_getByProps({ title: 'Import CA Certificate…' }));
			await waitFor(() => expect(UNSAFE_getByProps({ title: 'Remove' })).toBeTruthy());

			setServers([ new ServerModel('new', new URL(HOST)) ]);
			unmount();
			// The undo runs after the unmount, give it the chance to run
			await new Promise(resolve => setTimeout(resolve, 100));
			expect(restore).not.toHaveBeenCalled();
		});
	});

	it('should reload the certificates after a server check', async () => {
		const { getConfig } = mockTls();

		const { getByText, rerender } = renderSection(HOST);
		fireEvent.press(getByText('Certificates'));
		await waitFor(() => expect(getConfig).toHaveBeenCalledTimes(1));

		rerender(
			<ThemeProvider>
				<ServerCertificates host={HOST} checkCount={1} />
			</ThemeProvider>
		);
		await waitFor(() => expect(getConfig).toHaveBeenCalledTimes(2));
	});
});
