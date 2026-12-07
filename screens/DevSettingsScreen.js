/**
 * Copyright (c) 2025 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import React, { useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, FlatList, StyleSheet } from 'react-native';
import { ThemeContext } from 'react-native-elements';
import { SafeAreaView } from 'react-native-safe-area-context';

import ButtonListItem from '../components/ButtonListItem';
import SwitchListItem from '../components/SwitchListItem';
import { Screens } from '../constants/Screens';
import { useStores } from '../hooks/useStores';
import { isTlsSupported, Tls } from '../utils/Tls';

const DevSettingsScreen = () => {
	const { rootStore, settingStore } = useStores();
	const { theme } = useContext(ThemeContext);
	const { t } = useTranslation();

	const clearCertificates = async () => {
		await Tls.clearAll();
		rootStore.set({ isReloadRequired: true });
		Alert.alert(t('tls.clear'), t('tls.cleared'));
	};

	return (
		<SafeAreaView
			style={{
				...styles.container,
				backgroundColor: theme.colors.background
			}}
			edges={[ 'right', 'left' ]}
		>
			<FlatList
				data={[
					{
						key: 'experimental-audio-player-switch',
						title: 'Native Audio Player',
						badge: {
							value: 'Experimental',
							status: 'error'
						},
						value: settingStore.isExperimentalNativeAudioPlayerEnabled,
						onValueChange: (value) => {
							settingStore.set({ isExperimentalNativeAudioPlayerEnabled: value });
							rootStore.set({ isReloadRequired: true });
						}
					}
				]}
				renderItem={SwitchListItem}
				showsVerticalScrollIndicator={false}
				contentContainerStyle={styles.listContainer}
				ListFooterComponent={isTlsSupported() ? (
					<ButtonListItem
						index={1}
						item={{
							key: 'clear-certificates-button',
							title: t('tls.clear'),
							titleStyle: { color: theme.colors.error },
							onPress: clearCertificates
						}}
					/>
				) : null}
			/>
		</SafeAreaView>
	);
};

const styles = StyleSheet.create({
	container: {
		flex: 1
	},
	listContainer: {
		marginTop: 1
	}
});

DevSettingsScreen.displayName = Screens.DevSettingsScreen;

export default DevSettingsScreen;
