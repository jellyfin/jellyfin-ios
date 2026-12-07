/**
 * Copyright (c) 2025 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { MediaType } from '@jellyfin/sdk/lib/generated-client/models/media-type';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, Platform, StyleSheet, View } from 'react-native';
import { ThemeContext } from 'react-native-elements';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import AudioPlayer from '../components/AudioPlayer';
import ErrorView from '../components/ErrorView';
import NativeShellWebView from '../components/NativeShellWebView';
import VideoPlayer from '../components/VideoPlayer';
import Colors from '../constants/Colors';
import { Screens } from '../constants/Screens';
import { useStores } from '../hooks/useStores';
import { getIconName } from '../utils/Icons';
import { findTlsProblem, getTlsMessageValues } from '../utils/Tls';

class StaleLoadError extends Error {}

const ignoreStaleLoad = error => {
	if (!(error instanceof StaleLoadError)) console.warn(error);
};

const HomeScreen = () => {
	const { rootStore, serverStore, mediaStore, settingStore } = useStores();
	const navigation = useNavigation();
	const { t } = useTranslation();
	const insets = useSafeAreaInsets();
	const { theme } = useContext(ThemeContext);

	const [ isLoading, setIsLoading ] = useState(true);
	const [ httpErrorStatus, setHttpErrorStatus ] = useState(null);
	// Certificate problem that made the web view fail: { message, issuer }
	const [ tlsError, setTlsError ] = useState(null);
	const loadStartTime = useRef(0);

	const webview = useRef(null);

	useEffect(() => {
		// Pressing the Home tab when it is already active navigates to home screen in webview
		navigation.getParent()?.addListener('tabPress', e => {
			if (navigation.isFocused()) {
				// Prevent default behavior
				e.preventDefault();
				// Call the web router to navigate home
				webview.current?.injectJavaScript('window.ExpoRouterShim && window.ExpoRouterShim.home();');
			}
		});
	}, []);

	useFocusEffect(
		useCallback(() => {
			const onBackPress = () => {
				webview.current?.injectJavaScript('window.ExpoRouterShim && window.ExpoRouterShim.back();');
				return true;
			};

			BackHandler.addEventListener('hardwareBackPress', onBackPress);

			return () => BackHandler.removeEventListener('hardwareBackPress', onBackPress);
		}, [ webview ])
	);

	// Report media updates to the audio/video plugin
	useEffect(() => {
		if (!mediaStore.isLocalFile) {
			const status = {
				didPlayerCloseManually: rootStore.didPlayerCloseManually,
				uri: mediaStore.uri,
				isFinished: mediaStore.isFinished,
				isPlaying: mediaStore.isPlaying,
				positionTicks: mediaStore.positionTicks,
				positionMillis: mediaStore.getPositionMillis()
			};

			if (mediaStore.type === MediaType.Audio) {
				webview.current?.injectJavaScript(`window.ExpoAudioPlayer && window.ExpoAudioPlayer._reportStatus(${JSON.stringify(status)});`);
			} else if (mediaStore.type === MediaType.Video) {
				webview.current?.injectJavaScript(`window.ExpoVideoPlayer && window.ExpoVideoPlayer._reportStatus(${JSON.stringify(status)});`);
			}
		}
	}, [
		mediaStore.type,
		mediaStore.uri,
		mediaStore.isFinished,
		mediaStore.isLocalFile,
		mediaStore.isPlaying,
		mediaStore.positionTicks
	]);

	// Clear the error state when the active server changes
	useEffect(() => {
		setIsLoading(true);
	}, [ settingStore.activeServer ]);

	useEffect(() => {
		if (rootStore.isReloadRequired) {
			webview.current?.reload();
			rootStore.set({ isReloadRequired: false });
		}
	}, [ rootStore.isReloadRequired ]);

	/**
	 * The certificate problem of this load that explains a failed load or an HTTP error, or null.
	 * The state is the one of onError (code) or onHttpError (statusCode).
	 */
	const findTlsError = async (state) => {
		const since = loadStartTime.current;
		const tls = await findTlsProblem(serverStore.servers[settingStore.activeServer]?.urlString, {
			since,
			code: state?.code,
			statusCode: state?.statusCode
		});
		// A new load started while the problem was read: its result does not belong to it
		if (since !== loadStartTime.current) throw new StaleLoadError();
		return tls && { message: tls.message, values: getTlsMessageValues(tls.problem, t('common.unknown')) };
	};

	useEffect(() => {
		if (httpErrorStatus) {
			const errorCode = httpErrorStatus.description || httpErrorStatus.statusCode;
			navigation.replace(Screens.ErrorScreen, {
				icon: {
					name: 'cloud-off',
					type: 'material'
				},
				heading: httpErrorStatus.tlsError ?
					t('home.errors.tls.heading') :
					t([ `home.errors.${errorCode}.heading`, 'home.errors.http.heading' ]),
				message: httpErrorStatus.tlsError ?
					t(`home.errors.tls.${httpErrorStatus.tlsError.message}`, httpErrorStatus.tlsError.values) :
					t([ `home.errors.${errorCode}.description`, 'home.errors.http.description' ]),
				details: [
					t('home.errorCode', { errorCode }),
					t('home.errorUrl', { url: httpErrorStatus.url })
				],
				buttonIcon: {
					name: getIconName('refresh'),
					type: 'ionicon'
				},
				buttonTitle: t('home.retry')
			});
		}
	}, [ httpErrorStatus ]);

	// NOTE: We use a standard View and insets to workaround https://github.com/AppAndFlow/react-native-safe-area-context/issues/204
	const safeAreaPadding = {};
	if (!rootStore.isFullscreen) {
		safeAreaPadding.paddingLeft = insets.left;
		safeAreaPadding.paddingRight = insets.right;

		// When not in fullscreen, the top adjustment is handled by the spacer View for iOS
		if (Platform.OS !== 'ios') {
			safeAreaPadding.paddingTop = insets.top;
		}
	}

	// Hide webview until loaded
	const webviewStyle = (isLoading || httpErrorStatus) ? StyleSheet.compose(styles.container, styles.loading) : styles.container;

	if (!serverStore.servers || serverStore.servers.length === 0) {
		return null;
	}
	const server = serverStore.servers[settingStore.activeServer];

	return (
		<View
			style={{
				...styles.container,
				...safeAreaPadding,
				backgroundColor: rootStore.isFullscreen ? Colors.blue : theme.colors.background
			}}
		>
			{Platform.OS === 'ios' && !rootStore.isFullscreen && (
				<View style={{
					backgroundColor: theme.colors.grey0,
					height: insets.top
				}} />
			)}
			{server && server.urlString ? (
				<>
					<NativeShellWebView
						ref={webview}
						style={webviewStyle}
						containerStyle={webviewStyle}
						refreshControlProps={{
							// iOS colors
							tintColor: theme.colors.grey1,
							backgroundColor: theme.colors.grey0,
							// Android colors
							colors: [ theme.colors.primary, theme.colors.secondary ],
							progressBackgroundColor: theme.colors.background
						}}
						// Error screen is displayed if loading fails
						renderError={errorCode => (
							<ErrorView
								icon={{
									name: 'cloud-off',
									type: 'material'
								}}
								heading={tlsError ?
									t('home.errors.tls.heading') :
									t([ `home.errors.${errorCode}.heading`, 'home.errors.offline.heading' ])}
								message={tlsError ?
									t(`home.errors.tls.${tlsError.message}`, tlsError.values) :
									t([ `home.errors.${errorCode}.description`, 'home.errors.offline.description' ])}
								details={[
									t('home.errorCode', { errorCode }),
									t('home.errorUrl', { url: server.urlString })
								]}
								buttonIcon={{
									name: getIconName('refresh'),
									type: 'ionicon'
								}}
								buttonTitle={t('home.retry')}
								onPress={() => webview.current?.reload()}
							/>
						)}
						// Loading screen is displayed when refreshing
						renderLoading={() => <View style={styles.container} />}
						// Update state on loading error
						onError={({ nativeEvent: state }) => {
							console.warn('Error', state);
							findTlsError(state).then(setTlsError).catch(ignoreStaleLoad);
						}}
						onHttpError={({ nativeEvent: state }) => {
							console.warn('HTTP Error', state);
							findTlsError(state)
								.catch(error => {
									if (error instanceof StaleLoadError) throw error;
									return null;
								})
								.then(problem => setHttpErrorStatus({ ...state, tlsError: problem }))
								.catch(ignoreStaleLoad);
						}}
						onLoadStart={() => {
							setIsLoading(true);
							setHttpErrorStatus(null);
							setTlsError(null);
							loadStartTime.current = Date.now();
						}}
						// Update state when loading is complete
						onLoadEnd={() => {
							setIsLoading(false);
						}}
						// Reload the webview if the process terminated in the background
						// refs: https://github.com/react-native-webview/react-native-webview/blob/1d8205af06dbb0bad0d8f208bb2a37ce5f732fd3/docs/Reference.md#oncontentprocessdidterminate
						onContentProcessDidTerminate={() => {
							webview.current?.reload();
						}}
					/>
					<AudioPlayer/>
					<VideoPlayer/>
				</>
			) : (
				<ErrorView
					heading={t('home.errors.invalidServer.heading')}
					message={t('home.errors.invalidServer.description')}
				/>
			)}
		</View>
	);
};

const styles = StyleSheet.create({
	container: {
		flex: 1
	},
	loading: {
		opacity: 0
	}
});

HomeScreen.displayName = Screens.HomeScreen;

export default HomeScreen;
