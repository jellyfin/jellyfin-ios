/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { renderHook, waitFor } from '@testing-library/react';
import { Alert } from 'react-native';

import '../../../../i18n';
import DownloadModel from '../../../../models/DownloadModel';
import { DownloadStatus } from '../../constants/DownloadStatus';
import { useDownloadHandler } from '../useDownloadHandler';

const mockDownloadStore = {
	downloads: new Map(),
	update: jest.fn(),
	retry: jest.fn()
};

jest.mock('../../../../hooks/useStores', () => ({
	useStores: () => ({
		downloadStore: mockDownloadStore,
		rootStore: {
			deviceId: 'device-id',
			getSdk: () => ({ createApi: () => ({}) })
		},
		settingStore: {
			isExperimentalDownloadsEnabled: false
		}
	})
}));

jest.mock('../../../../utils/File', () => ({
	ensurePathExists: jest.fn(() => Promise.reject(new Error('disk full')))
}));

describe('useDownloadHandler', () => {
	let model;

	beforeEach(() => {
		jest.spyOn(console, 'error').mockImplementation(() => { /* ignore expected error */ });
		jest.spyOn(Alert, 'alert').mockImplementation(() => { /* noop */ });

		model = new DownloadModel(
			{ Id: 'item-id', ServerId: 'server-id', Name: 'title' },
			'https://example.com/',
			'api-key',
			'file name.mkv',
			'https://example.com/download'
		);
		mockDownloadStore.downloads = new Map([[ model.key, model ]]);
		mockDownloadStore.update.mockClear();
		mockDownloadStore.retry.mockClear();
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('should offer to retry when a download fails', async () => {
		renderHook(() => useDownloadHandler(true));

		await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
		expect(model.status).toBe(DownloadStatus.Failed);

		const [ title, description, buttons ] = Alert.alert.mock.calls[0];
		expect(title).toBe('Download Failed');
		expect(description).toBe('"title" failed to download.');
		expect(buttons.map(b => b.text)).toEqual([ 'OK', 'Retry' ]);

		expect(mockDownloadStore.retry).not.toHaveBeenCalled();
		buttons[1].onPress();
		expect(mockDownloadStore.retry).toHaveBeenCalledWith(model);
	});
});
