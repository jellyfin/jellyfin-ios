/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { NativeModules, Platform } from 'react-native';

/**
 * Custom CA certificates and client certificates (mTLS) per https endpoint (host and port).
 * Backed by the native JellyfinTls module (ios/Jellyfin/Tls). Not available on other platforms.
 */

export interface CertificateInfo {
	sha256: string;
	subject: string;
	/** Start and end of the validity (ISO 8601), missing when they cannot be read */
	notBefore?: string;
	notAfter?: string;
}

export interface TlsConfig {
	ca: CertificateInfo[];
	client: CertificateInfo | null;
}

export interface PickedFile {
	name: string;
	base64: string;
}

export interface ClientCertificateImport {
	client: CertificateInfo;
	/** CA certificates contained in the PKCS#12 file, with their DER as base64 */
	contained: (CertificateInfo & { der: string })[];
}

/** Opaque: the snapshot itself stays in native code because it contains the private key */
export interface TlsSnapshot {
	token: string;
}

export const TlsProblemType = {
	Untrusted: 'untrusted',
	Expired: 'expired',
	NotYetValid: 'notYetValid',
	HostnameMismatch: 'hostnameMismatch',
	RejectedByIos: 'rejectedByIos',
	ClientCertificateRequired: 'clientCertificateRequired',
	ClientCertificateUnavailable: 'clientCertificateUnavailable',
	ClientCertificateSent: 'clientCertificateSent',
	ClientCertificateExpired: 'clientCertificateExpired'
} as const;
export type TlsProblemType = typeof TlsProblemType[keyof typeof TlsProblemType];

export interface TlsProblem {
	type: TlsProblemType;
	/**
	 * untrusted: the subject of the issuer of the server certificate,
	 * expired and notYetValid: the date (ISO 8601) of the end or the start of the validity,
	 * clientCertificateExpired: the date (ISO 8601) the client certificate expired,
	 * rejectedByIos: the reason given by iOS
	 */
	detail: string;
	time: number;
	/** For clientCertificateSent and clientCertificateExpired: a connection failed after the certificate was sent */
	rejected?: boolean;
}

/** Validation messages (addServer.validation.*) for TLS problems */
export const TlsValidationMessage = {
	Untrusted: 'tlsUntrusted',
	Expired: 'tlsExpired',
	NotYetValid: 'tlsNotYetValid',
	HostnameMismatch: 'tlsHostnameMismatch',
	RejectedByIos: 'tlsRejectedByIos',
	ClientCertificateRequired: 'tlsClientCertificateRequired',
	ClientCertificateUnavailable: 'tlsClientCertificateUnavailable',
	ClientCertificateExpired: 'tlsClientCertificateExpired',
	ClientCertificateRejected: 'tlsClientCertificateRejected'
} as const;
export type TlsValidationMessage = typeof TlsValidationMessage[keyof typeof TlsValidationMessage];

interface JellyfinTlsModule {
	getConfig(url: string): Promise<TlsConfig>;
	listEndpoints(): Promise<string[]>;
	importCa(url: string, base64: string): Promise<CertificateInfo[]>;
	removeCa(url: string, sha256: string): Promise<void>;
	importClientCertificate(url: string, base64: string, password: string): Promise<ClientCertificateImport>;
	removeClientCertificate(url: string): Promise<void>;
	snapshot(url: string): Promise<TlsSnapshot>;
	restore(url: string, snapshot: TlsSnapshot): Promise<void>;
	clearEndpoint(url: string): Promise<void>;
	clearAll(): Promise<void>;
	getLastProblem(url: string): Promise<TlsProblem | null>;
	clearProblem(url: string): Promise<void>;
	getFileType(base64: string): Promise<'certificate' | 'pkcs12' | 'unknown'>;
	pickFile(): Promise<PickedFile | null>;
	downloadFile(url: string): Promise<PickedFile>;
}

const nativeModule: JellyfinTlsModule | undefined = Platform.OS === 'ios' ? NativeModules.JellyfinTls : undefined;

export const isTlsSupported = (): boolean => !!nativeModule;

const requireModule = (): JellyfinTlsModule => {
	if (!nativeModule) {
		throw new Error('Certificates are not supported on this platform');
	}
	return nativeModule;
};

export const isHttps = (url: string | URL): boolean => {
	try {
		return new URL(url.toString()).protocol === 'https:';
	} catch {
		return false;
	}
};

export const Tls = {
	getConfig: (url: string) => requireModule().getConfig(url),
	listEndpoints: () => nativeModule?.listEndpoints() ?? Promise.resolve([]),
	importCa: (url: string, base64: string) => requireModule().importCa(url, base64),
	removeCa: (url: string, sha256: string) => requireModule().removeCa(url, sha256),
	importClientCertificate: (url: string, base64: string, password: string) =>
		requireModule().importClientCertificate(url, base64, password),
	removeClientCertificate: (url: string) => requireModule().removeClientCertificate(url),
	snapshot: (url: string) => requireModule().snapshot(url),
	restore: (url: string, snapshot: TlsSnapshot) => requireModule().restore(url, snapshot),
	clearEndpoint: (url: string) => nativeModule?.clearEndpoint(url) ?? Promise.resolve(),
	clearAll: () => nativeModule?.clearAll() ?? Promise.resolve(),
	getLastProblem: (url: string): Promise<TlsProblem | null> =>
		nativeModule?.getLastProblem(url) ?? Promise.resolve(null),
	clearProblem: (url: string) => nativeModule?.clearProblem(url) ?? Promise.resolve(),
	getFileType: (base64: string) => requireModule().getFileType(base64),
	pickFile: () => requireModule().pickFile(),
	downloadFile: (url: string) => requireModule().downloadFile(url)
};

/**
 * Maps the last TLS problem of a failed request to a validation message, or null when TLS is not the cause.
 */
export const getTlsValidationMessage = (problem: TlsProblem | null | undefined): TlsValidationMessage | null => {
	switch (problem?.type) {
		case TlsProblemType.Untrusted:
			return TlsValidationMessage.Untrusted;
		case TlsProblemType.Expired:
			return TlsValidationMessage.Expired;
		case TlsProblemType.NotYetValid:
			return TlsValidationMessage.NotYetValid;
		case TlsProblemType.HostnameMismatch:
			return TlsValidationMessage.HostnameMismatch;
		case TlsProblemType.RejectedByIos:
			return TlsValidationMessage.RejectedByIos;
		case TlsProblemType.ClientCertificateRequired:
			return TlsValidationMessage.ClientCertificateRequired;
		case TlsProblemType.ClientCertificateUnavailable:
			return TlsValidationMessage.ClientCertificateUnavailable;
		case TlsProblemType.ClientCertificateSent:
			// A certificate was sent but the request still failed
			return TlsValidationMessage.ClientCertificateRejected;
		case TlsProblemType.ClientCertificateExpired:
			return TlsValidationMessage.ClientCertificateExpired;
		default:
			return null;
	}
};

/** Messages about the client certificate, the only TLS problems a server can report with an HTTP 400 response */
export const isClientCertificateMessage = (message: TlsValidationMessage | null): boolean =>
	message === TlsValidationMessage.ClientCertificateRequired ||
	message === TlsValidationMessage.ClientCertificateUnavailable ||
	message === TlsValidationMessage.ClientCertificateExpired ||
	message === TlsValidationMessage.ClientCertificateRejected;

export const formatDate = (iso: string): string => {
	const date = new Date(iso);
	return isNaN(date.getTime()) ? iso : date.toLocaleDateString();
};

/**
 * The values of the TLS validation messages: issuer, date and reason. Missing values are replaced with `unknown`.
 */
export const getTlsMessageValues = (
	problem: TlsProblem | null | undefined,
	unknown: string
): { issuer: string, date: string, reason: string } => {
	const detail = problem?.detail || '';
	const isDate = problem?.type === TlsProblemType.Expired ||
		problem?.type === TlsProblemType.NotYetValid ||
		problem?.type === TlsProblemType.ClientCertificateExpired;
	return {
		issuer: detail || unknown,
		date: (isDate && detail) ? formatDate(detail) : unknown,
		reason: detail || unknown
	};
};

// NSURLError codes of failed TLS handshakes
const HANDSHAKE_ERROR_CODES = [ -1200, -1201, -1202, -1203, -1204, -1205, -1206 ];
// Servers can also close the connection (-1005) or cancel the authentication (-1012) after rejecting a client
// certificate, but networks drop connections too: only right after the certificate was sent
const CLOSED_ERROR_CODES = [ -1005, -1012 ];
const REJECTION_DELAY = 10000;

export interface TlsFailure {
	/** Time (ms) the failed attempt started, problems of earlier attempts do not explain it */
	since?: number;
	/** NSURLError code, when known (web view) */
	code?: number;
	/** HTTP status, when the server answered */
	statusCode?: number;
	/** Time (ms) of the failure */
	now?: number;
}

/**
 * The validation message that explains a failed request with the last TLS problem of its endpoint, or null when
 * the problem does not explain it.
 */
export const explainTlsProblem = (
	problem: TlsProblem | null | undefined,
	{ since = 0, code, statusCode, now = Date.now() }: TlsFailure = {}
): TlsValidationMessage | null => {
	// Problems of earlier attempts do not explain this one
	if (!problem || problem.time < since - 1000) return null;
	const message = getTlsValidationMessage(problem);
	if (!message) return null;
	if (statusCode !== undefined) {
		// The server answered: only a server that does not require a client certificate (nginx
		// "ssl_verify_client optional") reports a missing or bad one, with 400
		return statusCode === 400 && isClientCertificateMessage(message) ? message : null;
	}
	if (problem.type === TlsProblemType.ClientCertificateSent || problem.type === TlsProblemType.ClientCertificateExpired) {
		// A client certificate is sent on every connection, it was only rejected when the connection failed
		const isHandshake = code !== undefined && HANDSHAKE_ERROR_CODES.includes(code);
		const isClosed = code !== undefined && CLOSED_ERROR_CODES.includes(code) && now - problem.time < REJECTION_DELAY;
		return problem.rejected || isHandshake || isClosed ? message : null;
	}
	return message;
};

/** explainTlsProblem() with the last problem of the endpoint of the url, null for http urls */
export const findTlsProblem = async (
	url: string | undefined,
	failure: TlsFailure = {}
): Promise<{ message: TlsValidationMessage, problem: TlsProblem } | null> => {
	if (!url || !isHttps(url)) return null;
	const problem = await Tls.getLastProblem(url);
	const message = explainTlsProblem(problem, failure);
	return message && problem ? { message, problem } : null;
};

/**
 * Removes the certificates of a removed server, unless another server uses the same endpoint.
 */
export const forgetServerCertificates = async (removed: URL | undefined, remaining: { url: URL }[]) => {
	if (!removed || !isHttps(removed)) return;
	const isShared = remaining.some(server => isHttps(server.url) && server.url.host === removed.host);
	if (!isShared) {
		await Tls.clearEndpoint(removed.href);
	}
};
