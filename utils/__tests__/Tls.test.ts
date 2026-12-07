/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import {
	explainTlsProblem,
	forgetServerCertificates,
	getTlsMessageValues,
	getTlsValidationMessage,
	isClientCertificateMessage,
	isHttps,
	isTlsSupported,
	Tls,
	type TlsProblem,
	type TlsProblemType
} from '../Tls';

const problem = (type: string, detail = '', time = 1): TlsProblem => ({
	type: type as TlsProblemType,
	detail,
	time
});

describe('Tls', () => {
	describe('getTlsValidationMessage()', () => {
		it('should map TLS problems to validation messages', () => {
			expect(getTlsValidationMessage(problem('untrusted', 'Test CA'))).toBe('tlsUntrusted');
			expect(getTlsValidationMessage(problem('clientCertificateRequired'))).toBe('tlsClientCertificateRequired');
			expect(getTlsValidationMessage(problem('clientCertificateSent'))).toBe('tlsClientCertificateRejected');
			expect(getTlsValidationMessage(problem('expired'))).toBe('tlsExpired');
			expect(getTlsValidationMessage(problem('notYetValid'))).toBe('tlsNotYetValid');
			expect(getTlsValidationMessage(problem('hostnameMismatch'))).toBe('tlsHostnameMismatch');
			expect(getTlsValidationMessage(problem('rejectedByIos'))).toBe('tlsRejectedByIos');
			expect(getTlsValidationMessage(problem('clientCertificateUnavailable')))
				.toBe('tlsClientCertificateUnavailable');
			expect(getTlsValidationMessage(problem('clientCertificateExpired'))).toBe('tlsClientCertificateExpired');
		});

		it('should return null without a TLS problem', () => {
			expect(getTlsValidationMessage(null)).toBeNull();
			expect(getTlsValidationMessage(undefined)).toBeNull();
			expect(getTlsValidationMessage(problem('other'))).toBeNull();
		});
	});

	describe('explainTlsProblem()', () => {
		const sent = problem('clientCertificateSent', '', 5000);

		it('should ignore problems of earlier attempts', () => {
			expect(explainTlsProblem(problem('untrusted', 'CA', 1000), { since: 5000 })).toBeNull();
			expect(explainTlsProblem(problem('untrusted', 'CA', 5000), { since: 5000 })).toBe('tlsUntrusted');
		});

		it('should only blame a sent client certificate when the connection failed', () => {
			expect(explainTlsProblem(sent)).toBeNull();
			expect(explainTlsProblem({ ...sent, rejected: true })).toBe('tlsClientCertificateRejected');
			expect(explainTlsProblem(sent, { code: -1206 })).toBe('tlsClientCertificateRejected');
			expect(explainTlsProblem(sent, { code: -1005, now: 6000 })).toBe('tlsClientCertificateRejected');
			expect(explainTlsProblem(sent, { code: -1001, now: 6000 })).toBeNull();
		});

		it('should not blame a sent client certificate for a connection lost later', () => {
			expect(explainTlsProblem(sent, { code: -1005, now: 5000 + 60000 })).toBeNull();
			expect(explainTlsProblem(sent, { code: -1206, now: 5000 + 60000 })).toBe('tlsClientCertificateRejected');
		});

		it('should explain a rejected expired client certificate', () => {
			const expired = problem('clientCertificateExpired', '2020-01-01T00:00:00Z', 1);
			expect(explainTlsProblem(expired)).toBeNull();
			expect(explainTlsProblem({ ...expired, rejected: true })).toBe('tlsClientCertificateExpired');
		});

		it('should only explain HTTP 400 responses with client certificate problems', () => {
			expect(explainTlsProblem(sent, { statusCode: 400 })).toBe('tlsClientCertificateRejected');
			expect(explainTlsProblem(sent, { statusCode: 403 })).toBeNull();
			expect(explainTlsProblem(problem('untrusted', '', 1), { statusCode: 400 })).toBeNull();
		});
	});

	describe('forgetServerCertificates()', () => {
		afterEach(() => {
			jest.restoreAllMocks();
		});

		it('should clear the endpoint of a removed https server', async () => {
			const clearEndpoint = jest.spyOn(Tls, 'clearEndpoint').mockResolvedValue(undefined);
			await forgetServerCertificates(new URL('https://jellyfin.example:8920/jellyfin'), []);
			expect(clearEndpoint).toHaveBeenCalledWith('https://jellyfin.example:8920/jellyfin');
		});

		it('should keep certificates that another server uses', async () => {
			const clearEndpoint = jest.spyOn(Tls, 'clearEndpoint');
			await forgetServerCertificates(
				new URL('https://jellyfin.example:8920/jellyfin'),
				[{ url: new URL('https://jellyfin.example:8920/other') }]
			);
			await forgetServerCertificates(new URL('http://jellyfin.example'), []);
			expect(clearEndpoint).not.toHaveBeenCalled();
		});
	});

	describe('isClientCertificateMessage()', () => {
		it('should only accept client certificate messages', () => {
			expect(isClientCertificateMessage('tlsClientCertificateRequired')).toBe(true);
			expect(isClientCertificateMessage('tlsClientCertificateUnavailable')).toBe(true);
			expect(isClientCertificateMessage('tlsClientCertificateRejected')).toBe(true);
			expect(isClientCertificateMessage('tlsUntrusted')).toBe(false);
			expect(isClientCertificateMessage(null)).toBe(false);
		});
	});

	describe('getTlsMessageValues()', () => {
		it('should format the date of validity problems', () => {
			const values = getTlsMessageValues(problem('expired', '2020-02-01T00:00:00Z'), '?');
			expect(values.date).toBe(new Date('2020-02-01T00:00:00Z').toLocaleDateString());
		});

		it('should format the date of an expired client certificate', () => {
			const values = getTlsMessageValues(problem('clientCertificateExpired', '2020-02-01T00:00:00Z'), '?');
			expect(values.date).toBe(new Date('2020-02-01T00:00:00Z').toLocaleDateString());
		});

		it('should pass the issuer and the reason', () => {
			expect(getTlsMessageValues(problem('untrusted', 'Test CA'), '?').issuer).toBe('Test CA');
			expect(getTlsMessageValues(problem('rejectedByIos', 'too long'), '?').reason).toBe('too long');
		});

		it('should use the fallback for missing values', () => {
			expect(getTlsMessageValues(null, '?')).toEqual({ issuer: '?', date: '?', reason: '?' });
			expect(getTlsMessageValues(problem('untrusted', 'Test CA'), '?').date).toBe('?');
		});
	});

	describe('isHttps()', () => {
		it('should only accept https urls', () => {
			expect(isHttps('https://foobar:8920/jellyfin/')).toBe(true);
			expect(isHttps(new URL('https://foobar'))).toBe(true);
			expect(isHttps('http://foobar')).toBe(false);
			expect(isHttps('not a url')).toBe(false);
		});
	});

	describe('without the native module', () => {
		it('should not be supported', () => {
			expect(isTlsSupported()).toBe(false);
		});

		it('should resolve the diagnostics without a problem', async () => {
			await expect(Tls.getLastProblem('https://foobar/')).resolves.toBeNull();
			await expect(Tls.clearProblem('https://foobar/')).resolves.toBeUndefined();
			await expect(Tls.listEndpoints()).resolves.toEqual([]);
		});

		it('should reject imports', () => {
			expect(() => Tls.importCa('https://foobar/', '')).toThrow('Certificates are not supported on this platform');
		});
	});
});
