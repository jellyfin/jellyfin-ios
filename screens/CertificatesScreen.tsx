/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { useFocusEffect } from '@react-navigation/native';
import React, { useCallback, useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, SectionList, StyleSheet, View } from 'react-native';
import { Icon, ListItem, Text, ThemeContext } from 'react-native-elements';
import { SafeAreaView } from 'react-native-safe-area-context';

import ButtonListItem from '../components/ButtonListItem';
import { Screens } from '../constants/Screens';
import { useStores } from '../hooks/useStores';
import { getIconName } from '../utils/Icons';
import { validateServer } from '../utils/ServerValidator';
import { type CertificateInfo, formatDate, getTlsMessageValues, isHttps, Tls, type TlsConfig, type TlsProblem } from '../utils/Tls';
import { importCaCertificate, importClientCertificate, showError } from '../utils/TlsPrompts';

interface CertificateRow {
	key: string;
	certificate?: CertificateInfo;
	/** Text shown when there is no certificate */
	empty?: string;
	onRemove?: () => void;
}

interface ButtonRow {
	key: string;
	title: string;
	onPress: () => void;
}

const formatFingerprint = (sha256: string) => sha256.slice(0, 16).match(/../g)?.join(':') + '…';

/** The translation key and date of the validity of a certificate, null when the dates are unknown */
export const getValidity = (certificate: CertificateInfo, now = Date.now()) => {
	if (certificate.notAfter && Date.parse(certificate.notAfter) < now) {
		return { key: 'tls.validity.expired', date: certificate.notAfter, isValid: false };
	}
	if (certificate.notBefore && Date.parse(certificate.notBefore) > now) {
		return { key: 'tls.validity.notYet', date: certificate.notBefore, isValid: false };
	}
	if (certificate.notAfter) {
		return { key: 'tls.validity.until', date: certificate.notAfter, isValid: true };
	}
	return null;
};

/**
 * The imported CA certificates and the client certificate of the active server.
 */
const CertificatesScreen = () => {
	const { rootStore, serverStore, settingStore } = useStores();
	const { t } = useTranslation();
	const { theme } = useContext(ThemeContext);
	const [ config, setConfig ] = useState<TlsConfig | null>(null);

	const server = serverStore.servers[settingStore.activeServer];
	const url: string = server?.urlString || '';
	const supported = isHttps(url);
	const endpoint = supported ? new URL(url).host : '';

	const load = useCallback(() => {
		if (!supported) return;
		Tls.getConfig(url)
			.then(setConfig)
			.catch(error => showError(t, error));
	}, [ url, supported ]);

	useFocusEffect(load);

	const onChanged = () => {
		// The web view keeps connections, reload it with the new certificates
		rootStore.set({ isReloadRequired: true });
		load();
	};

	/** Imports, then checks the server. When the check fails, the user decides whether to keep the change. */
	const importAndCheck = (importer: () => Promise<boolean>) => checkImport(importer)
		.catch(error => showError(t, error));

	const checkImport = async (importer: () => Promise<boolean>) => {
		const snapshot = await Tls.snapshot(url);
		if (!(await importer())) return;

		const validation: { isValid: boolean, message?: string, tlsProblem?: TlsProblem | null } =
			await validateServer(server);
		if (!validation.isValid) {
			const reason = t(
				[ `addServer.validation.${validation.message || 'invalid'}`, 'addServer.validation.invalid' ],
				getTlsMessageValues(validation.tlsProblem, t('common.unknown'))
			);
			const keep = await new Promise<boolean>(resolve => Alert.alert(
				t('tls.check.title'),
				t('tls.check.description', { reason }),
				[
					{ text: t('tls.check.undo'), style: 'cancel', onPress: () => resolve(false) },
					{ text: t('tls.check.keep'), onPress: () => resolve(true) }
				],
				{ cancelable: false }
			));
			if (!keep) {
				await Tls.restore(url, snapshot);
			}
		}
		onChanged();
	};

	const confirmRemove = (message: string, remove: () => Promise<void>) => {
		Alert.alert(
			t('tls.remove'),
			// The web view keeps its open connections, iOS has no API to close them
			`${message}\n\n${t('tls.removeRestart')}`,
			[
				{ text: t('common.cancel'), style: 'cancel' },
				{
					text: t('tls.remove'),
					style: 'destructive',
					onPress: () => {
						remove().then(onChanged).catch(error => showError(t, error));
					}
				}
			]
		);
	};

	const caRows: CertificateRow[] = config?.ca.length ?
		config.ca.map(certificate => ({
			key: `ca-${certificate.sha256}`,
			certificate,
			onRemove: () => confirmRemove(
				t('tls.caRemove', { endpoint }),
				() => Tls.removeCa(url, certificate.sha256)
			)
		})) :
		[{ key: 'ca-none', empty: t('tls.caNone') }];

	const clientRows: CertificateRow[] = config?.client ?
		[{
			key: 'client',
			certificate: config.client,
			onRemove: () => confirmRemove(
				t('tls.clientRemove', { endpoint }),
				() => Tls.removeClientCertificate(url)
			)
		}] :
		[{ key: 'client-none', empty: t('tls.clientNone') }];

	const renderCertificate = ({ item, index }: { item: CertificateRow, index: number }) => {
		const validity = item.certificate && getValidity(item.certificate);
		return (
			<ListItem
				testID='certificate-list-item'
				topDivider={index === 0}
				bottomDivider
				onPress={item.onRemove}
				disabled={!item.onRemove}
			>
				<ListItem.Content>
					<ListItem.Title style={item.certificate ? undefined : { color: theme.colors?.grey1 }}>
						{item.certificate ? item.certificate.subject || t('common.unknown') : item.empty}
					</ListItem.Title>
					{item.certificate && (
						<ListItem.Subtitle style={{ color: theme.colors?.grey1 }}>
							{t('tls.fingerprint', { fingerprint: formatFingerprint(item.certificate.sha256) })}
						</ListItem.Subtitle>
					)}
					{validity && (
						<ListItem.Subtitle style={{ color: validity.isValid ? theme.colors?.grey1 : theme.colors?.error }}>
							{t(validity.key, { date: formatDate(validity.date) })}
						</ListItem.Subtitle>
					)}
				</ListItem.Content>
				{item.onRemove && (
					// A tap removes the certificate, a chevron would suggest that it opens details
					<Icon
						type='ionicon'
						name={getIconName('trash-outline')}
						color={theme.colors?.error}
						accessibilityLabel={t('tls.remove')}
					/>
				)}
			</ListItem>
		);
	};

	const renderButton = ({ item, index }: { item: ButtonRow, index: number }) => (
		<ButtonListItem item={item} index={index} />
	);

	const sections = supported ? [
		{
			key: 'ca',
			title: t('tls.caSection'),
			footer: t('tls.caInfo', { endpoint }),
			data: caRows,
			renderItem: renderCertificate
		},
		{
			key: 'ca-import',
			data: [{
				key: 'ca-import-button',
				title: t('tls.caImport'),
				onPress: () => importAndCheck(() => importCaCertificate(
					t, url, t('tls.caImport'), t('tls.caImportDescription')
				))
			}],
			renderItem: renderButton
		},
		{
			key: 'client',
			title: t('tls.clientSection'),
			footer: t('tls.clientInfo', { endpoint }),
			data: clientRows,
			renderItem: renderCertificate
		},
		{
			key: 'client-import',
			data: [{
				key: 'client-import-button',
				title: t('tls.clientImport'),
				onPress: () => importAndCheck(() => importClientCertificate(
					t, url, endpoint, t('tls.clientImport'), t('tls.clientImportDescription')
				))
			}],
			renderItem: renderButton
		}
	] : [];

	return (
		<SafeAreaView
			style={{
				...styles.container,
				backgroundColor: theme.colors?.background
			}}
			edges={[ 'right', 'left' ]}
		>
			<SectionList
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				sections={sections as any}
				extraData={config}
				ListHeaderComponent={
					<Text style={{ ...styles.intro, color: theme.colors?.grey1 }}>
						{supported ? t('tls.certificatesFor', { endpoint }) : t('tls.errors.httpsOnly')}
					</Text>
				}
				renderSectionHeader={({ section: { title } }) => (title ? (
					<Text style={{ ...styles.header, color: theme.colors?.grey1 }}>{title}</Text>
				) : <View style={styles.spacer} />)}
				renderSectionFooter={({ section: { footer } }) => (footer ? (
					<Text style={{ ...styles.footer, color: theme.colors?.grey1 }}>{footer}</Text>
				) : null)}
				stickySectionHeadersEnabled={false}
				showsVerticalScrollIndicator={false}
			/>
		</SafeAreaView>
	);
};

const styles = StyleSheet.create({
	container: {
		flex: 1
	},
	intro: {
		paddingHorizontal: 15,
		paddingTop: 15
	},
	header: {
		fontWeight: '600',
		paddingTop: 20,
		paddingBottom: 8,
		paddingHorizontal: 15
	},
	footer: {
		fontSize: 13,
		paddingTop: 8,
		paddingBottom: 12,
		paddingHorizontal: 15
	},
	spacer: {
		height: 0
	}
});

CertificatesScreen.displayName = Screens.CertificatesScreen;

export default CertificatesScreen;
