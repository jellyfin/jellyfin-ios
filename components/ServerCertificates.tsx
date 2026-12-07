/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Button, Icon, Text, ThemeContext } from 'react-native-elements';

import { useServerStore } from '../stores/ServerStore';
import { getIconName } from '../utils/Icons';
import { parseUrl } from '../utils/ServerValidator';
import { isHttps, isTlsSupported, Tls, type TlsConfig, type TlsSnapshot } from '../utils/Tls';
import { importCaCertificate, importClientCertificate, showError } from '../utils/TlsPrompts';

interface Draft {
	url: string;
	snapshot: TlsSnapshot;
}

const parseHttpsUrl = (host: string): URL | null => {
	try {
		const url = parseUrl(host);
		// A partly typed host can parse to another one, "https://12" is 0.0.0.12
		return isHttps(url) && host.toLowerCase().includes(url.hostname) ? url : null;
	} catch {
		return null;
	}
};

/**
 * Restores the certificates of the drafts whose server was not added. Servers that existed before the screen was
 * opened do not count: importing here for their address and leaving without adding a server is undone too.
 */
const restoreDrafts = (drafts: Map<string, Draft>, existingServerIds: Set<string>) => {
	const servers = useServerStore.getState().servers;
	drafts.forEach((draft, endpoint) => {
		const added = servers.some(server =>
			!existingServerIds.has(server.id) && isHttps(server.url) && server.url.host === endpoint
		);
		if (!added) {
			Tls.restore(draft.url, draft.snapshot).catch(console.warn);
		}
	});
	drafts.clear();
};

/**
 * Optional section of the add server screen to import certificates before the first connection.
 * The certificates are only kept when the server is added.
 */
interface ServerCertificatesProps {
	host: string;
	/** Changes after each server check, which can import and restore certificates */
	checkCount?: number;
}

const ServerCertificates = ({ host, checkCount = 0 }: ServerCertificatesProps) => {
	const { t } = useTranslation();
	const { theme } = useContext(ThemeContext);
	const [ isExpanded, setIsExpanded ] = useState(false);
	const [ config, setConfig ] = useState<TlsConfig | null>(null);
	const [ revision, setRevision ] = useState(0);
	// Configuration of each endpoint before its first import here: endpoint -> draft
	const drafts = useRef(new Map<string, Draft>());
	const existingServerIds = useRef(new Set(useServerStore.getState().servers.map(server => server.id)));

	const url = useMemo(() => parseHttpsUrl(host), [ host ]);
	const endpoint = url?.host || '';

	useEffect(() => () => restoreDrafts(drafts.current, existingServerIds.current), []);

	useEffect(() => {
		let isCurrent = true;
		setConfig(null);
		if (url && isExpanded) {
			Tls.getConfig(url.href)
				.then(value => isCurrent && setConfig(value))
				.catch(console.warn);
		}
		return () => {
			isCurrent = false;
		};
	}, [ url?.href, isExpanded, revision, checkCount ]);

	if (!isTlsSupported()) return null;

	const importWith = async (importer: (href: string) => Promise<boolean>) => {
		if (!url) return;
		try {
			// Only the first import for an address is undone, and only when something was imported
			const snapshot = drafts.current.has(endpoint) ? null : await Tls.snapshot(url.href);
			const imported = await importer(url.href);
			if (imported && snapshot) {
				drafts.current.set(endpoint, { url: url.href, snapshot });
			}
		} catch (error) {
			showError(t, error);
		}
		setRevision(value => value + 1);
	};

	const draft = drafts.current.get(endpoint);
	const onRemove = () => {
		if (!draft) return;
		Alert.alert(
			t('tls.remove'),
			t('tls.advanced.remove', { endpoint }),
			[
				{ text: t('common.cancel'), style: 'cancel' },
				{
					text: t('tls.remove'),
					style: 'destructive',
					onPress: () => {
						drafts.current.delete(endpoint);
						Tls.restore(draft.url, draft.snapshot)
							.then(() => setRevision(value => value + 1))
							.catch(error => showError(t, error));
					}
				}
			]
		);
	};

	const lines: string[] = [];
	if (config?.ca.length) {
		lines.push(t('tls.advanced.ca', { subjects: config.ca.map(ca => ca.subject).join(', ') }));
	}
	if (config?.client) {
		lines.push(t('tls.advanced.client', { subject: config.client.subject || t('common.unknown') }));
	}

	const textStyle = { ...styles.text, color: theme.colors?.grey1 };

	return (
		<View style={styles.container} testID='server-certificates'>
			<TouchableOpacity
				style={styles.header}
				onPress={() => setIsExpanded(value => !value)}
				accessibilityRole='button'
				accessibilityState={{ expanded: isExpanded }}
			>
				<Text style={{ ...styles.title, color: theme.colors?.grey1 }}>{t('tls.advanced.title')}</Text>
				<Icon
					type='ionicon'
					name={getIconName(isExpanded ? 'chevron-up' : 'chevron-down')}
					size={18}
					color={theme.colors?.grey1}
				/>
			</TouchableOpacity>
			{isExpanded && (
				<View>
					<Text style={textStyle}>{t('tls.advanced.description')}</Text>
					{url ? (
						<>
							<Text style={textStyle}>{t('tls.advanced.for', { endpoint })}</Text>
							{lines.length > 0 ?
								lines.map(line => <Text key={line} style={textStyle}>{line}</Text>) :
								<Text style={textStyle}>{t('tls.advanced.none')}</Text>}
							<Button
								type='clear'
								title={t('tls.advanced.importCa')}
								titleStyle={styles.button}
								onPress={() => importWith(href => importCaCertificate(
									t, href, t('tls.caImport'), t('tls.caImportDescription')
								))}
							/>
							<Button
								type='clear'
								title={t('tls.advanced.importClient')}
								titleStyle={styles.button}
								onPress={() => importWith(href => importClientCertificate(
									t, href, endpoint, t('tls.clientImport'), t('tls.clientImportDescription')
								))}
							/>
							{draft && (
								<Button
									type='clear'
									title={t('tls.remove')}
									titleStyle={{ ...styles.button, color: theme.colors?.error }}
									onPress={onRemove}
								/>
							)}
						</>
					) : (
						<Text style={textStyle}>{t('tls.advanced.enterAddress')}</Text>
					)}
				</View>
			)}
		</View>
	);
};

const styles = StyleSheet.create({
	container: {
		paddingHorizontal: 10
	},
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingVertical: 6
	},
	title: {
		fontSize: 15,
		fontWeight: '600',
		marginRight: 4
	},
	text: {
		fontSize: 13,
		paddingVertical: 3
	},
	button: {
		fontSize: 15
	}
});

export default ServerCertificates;
