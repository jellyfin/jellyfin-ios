/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import type { TFunction } from 'i18next';
import { Alert, type AlertButton } from 'react-native';

import {
	type CertificateInfo,
	findTlsProblem,
	formatDate,
	getTlsMessageValues,
	type PickedFile,
	Tls,
	type TlsFailure,
	type TlsProblem,
	TlsValidationMessage
} from './Tls';

interface Choice<T> {
	text: string;
	value: T;
	style?: AlertButton['style'];
}

const ask = <T>(title: string, message: string, choices: Choice<T>[]): Promise<T> => new Promise(resolve => {
	Alert.alert(
		title,
		message,
		choices.map(choice => ({ text: choice.text, style: choice.style, onPress: () => resolve(choice.value) })),
		{ cancelable: false }
	);
});

const promptText = (
	t: TFunction,
	title: string,
	message: string,
	type: 'plain-text' | 'secure-text',
	defaultValue = ''
): Promise<string | null> => new Promise(resolve => {
	Alert.prompt(
		title,
		message,
		[
			{ text: t('common.cancel'), style: 'cancel', onPress: () => resolve(null) },
			{ text: t('common.ok'), onPress: (value?: string) => resolve(value ?? '') }
		],
		type,
		defaultValue,
		type === 'plain-text' ? 'url' : 'default'
	);
});

export const showError = (t: TFunction, error: unknown, values: Record<string, string> = {}) => {
	const code = (error as { code?: string })?.code || 'unrecognized';
	const reason = (error as Error)?.message || code;
	Alert.alert(
		t('tls.errors.title'),
		t([ `tls.errors.${code}`, 'tls.errors.failed' ], { reason, ...values })
	);
};

type Source = 'file' | 'url' | null;

const getFile = async (t: TFunction, source: Source): Promise<PickedFile | null> => {
	if (source === 'file') {
		return Tls.pickFile();
	}
	if (source === 'url') {
		const address = await promptText(t, t('tls.url.title'), t('tls.url.description'), 'plain-text', 'https://');
		if (!address?.trim()) return null;
		try {
			return await Tls.downloadFile(address.trim());
		} catch (error) {
			showError(t, { code: 'downloadFailed', message: (error as Error)?.message });
			return null;
		}
	}
	return null;
};

const sourceChoices = (t: TFunction): Choice<Source>[] => [
	{ text: t('tls.fromFile'), value: 'file' },
	{ text: t('tls.fromUrl'), value: 'url' },
	{ text: t('common.cancel'), value: null, style: 'cancel' }
];

/**
 * Asks where the CA certificate comes from and imports it. Resolves true when it was imported.
 */
export const importCaCertificate = async (t: TFunction, url: string, title: string, message: string): Promise<boolean> => {
	const source = await ask(title, message, sourceChoices(t));
	const file = await getFile(t, source);
	if (!file) return false;
	try {
		if (await Tls.getFileType(file.base64) === 'pkcs12') {
			showError(t, { code: 'pkcs12NotCa' });
			return false;
		}
		await Tls.importCa(url, file.base64);
		return true;
	} catch (error) {
		showError(t, error);
		return false;
	}
};

/**
 * Asks whether to keep a client certificate that is expired or not valid yet. Resolves true for a valid one.
 */
const confirmValidity = async (t: TFunction, certificate: CertificateInfo): Promise<boolean> => {
	const now = Date.now();
	let key: string | null = null;
	let date = '';
	if (certificate.notAfter && Date.parse(certificate.notAfter) < now) {
		key = 'tls.clientValidity.expired';
		date = certificate.notAfter;
	} else if (certificate.notBefore && Date.parse(certificate.notBefore) > now) {
		key = 'tls.clientValidity.notYet';
		date = certificate.notBefore;
	}
	if (!key) return true;
	return ask(
		t('tls.clientValidity.title'),
		t(key, { subject: certificate.subject || t('common.unknown'), date: formatDate(date) }),
		[
			{ text: t('tls.clientValidity.cancel'), value: false, style: 'cancel' },
			{ text: t('tls.clientValidity.import'), value: true }
		]
	);
};

/**
 * Asks where the PKCS#12 file comes from, asks for its password and imports it. Offers to trust the CA certificates
 * contained in the file. Resolves true when the client certificate was imported.
 */
export const importClientCertificate = async (
	t: TFunction,
	url: string,
	endpoint: string,
	title: string,
	message: string
): Promise<boolean> => {
	const source = await ask(title, message, sourceChoices(t));
	const file = await getFile(t, source);
	if (!file) return false;

	// Check the file before asking for a password
	const type = await Tls.getFileType(file.base64);
	if (type === 'certificate') {
		const trust = await ask(
			t('tls.caInsteadOfClient.title'),
			t('tls.caInsteadOfClient.description', { name: file.name, endpoint }),
			[
				{ text: t('common.cancel'), value: false, style: 'cancel' },
				{ text: t('tls.containedCa.trust'), value: true }
			]
		);
		if (!trust) return false;
		try {
			await Tls.importCa(url, file.base64);
			return true;
		} catch (error) {
			showError(t, error);
			return false;
		}
	}
	if (type === 'unknown') {
		showError(t, { code: 'unrecognized' });
		return false;
	}

	let passwordMessage = t('tls.password.description', { name: file.name });
	const snapshot = await Tls.snapshot(url);
	for (;;) {
		const password = await promptText(t, t('tls.password.title'), passwordMessage, 'secure-text');
		if (password === null) return false;
		try {
			const result = await Tls.importClientCertificate(url, file.base64, password);
			if (!(await confirmValidity(t, result.client))) {
				await Tls.restore(url, snapshot);
				return false;
			}
			if (result.contained.length > 0) {
				const trust = await ask(
					t('tls.containedCa.title'),
					t('tls.containedCa.description', {
						endpoint,
						subjects: result.contained.map(ca => ca.subject).join('\n')
					}),
					[
						{ text: t('tls.containedCa.skip'), value: false, style: 'cancel' },
						{ text: t('tls.containedCa.trust'), value: true }
					]
				);
				if (trust) {
					try {
						for (const ca of result.contained) {
							await Tls.importCa(url, ca.der);
						}
					} catch (error) {
						// The client certificate is imported, only the CA certificates are missing
						showError(t, error);
					}
				}
			}
			return true;
		} catch (error) {
			if ((error as { code?: string })?.code === 'wrongPassword') {
				passwordMessage = t('tls.password.retry', { name: file.name });
				continue;
			}
			showError(t, error);
			return false;
		}
	}
};

/**
 * Offers to import the certificate that fixes a TLS problem of a server check.
 * Resolves true when a certificate was imported and the check should run again.
 */
export const resolveTlsProblem = async (
	t: TFunction,
	url: URL,
	message: string,
	problem?: TlsProblem | null
): Promise<boolean> => {
	const endpoint = url.host || url.hostname;
	switch (message) {
		case TlsValidationMessage.Untrusted:
			return importCaCertificate(
				t,
				url.href,
				t('tls.importCa.title'),
				t('tls.importCa.description', { endpoint, issuer: problem?.detail || t('common.unknown') })
			);
		case TlsValidationMessage.ClientCertificateRequired:
			return importClientCertificate(
				t, url.href, endpoint, t('tls.importClient.title'), t('tls.importClient.description', { endpoint })
			);
		case TlsValidationMessage.ClientCertificateRejected:
			return importClientCertificate(
				t, url.href, endpoint, t('tls.importClient.title'), t('tls.importClient.rejected', { endpoint })
			);
		case TlsValidationMessage.ClientCertificateExpired:
			return importClientCertificate(
				t, url.href, endpoint, t('tls.importClient.title'), t('tls.importClient.expired', {
					endpoint,
					date: getTlsMessageValues(problem, t('common.unknown')).date
				})
			);
		case TlsValidationMessage.ClientCertificateUnavailable:
			return importClientCertificate(
				t, url.href, endpoint, t('tls.importClient.title'), t('tls.importClient.unavailable', { endpoint })
			);
		default:
			// Another CA certificate does not fix an expired certificate, a wrong address or a certificate iOS refuses
			return false;
	}
};

/**
 * The translated explanation of a failed request (player, download) by a certificate problem, or null.
 */
export const describeTlsFailure = async (
	t: TFunction,
	url: string | undefined,
	failure: TlsFailure
): Promise<{ heading: string, message: string } | null> => {
	const tls = await findTlsProblem(url, failure).catch(() => null);
	if (!tls) return null;
	return {
		heading: t('home.errors.tls.heading'),
		message: t(`home.errors.tls.${tls.message}`, getTlsMessageValues(tls.problem, t('common.unknown')))
	};
};
