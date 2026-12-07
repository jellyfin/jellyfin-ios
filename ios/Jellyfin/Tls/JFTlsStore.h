/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

#import <Foundation/Foundation.h>
#import <Security/Security.h>

NS_ASSUME_NONNULL_BEGIN

/// Problems seen during TLS handshakes, read by JS to explain failed connections.
extern NSString *const JFTlsProblemUntrusted;
/// The detail is the date (ISO 8601) the server certificate expired or becomes valid
extern NSString *const JFTlsProblemExpired;
extern NSString *const JFTlsProblemNotYetValid;
extern NSString *const JFTlsProblemHostnameMismatch;
/// iOS refuses the certificate for another reason (validity too long, key usage, weak key). The detail is the reason.
extern NSString *const JFTlsProblemRejectedByIos;
extern NSString *const JFTlsProblemClientCertificateRequired;
/// A client certificate is configured but can no longer be loaded from the Keychain
extern NSString *const JFTlsProblemClientCertificateUnavailable;
/// Not a problem by itself: a client certificate was sent. A failed request after it means it was rejected.
extern NSString *const JFTlsProblemClientCertificateSent;
/// The client certificate was sent but it has expired, the detail is the date (ISO 8601) it expired
extern NSString *const JFTlsProblemClientCertificateExpired;

typedef void (^JFTlsChallengeCompletion)(NSURLSessionAuthChallengeDisposition disposition, NSURLCredential *_Nullable credential);

/**
 * Custom CA certificates and one client certificate (PKCS#12) per TLS endpoint (host and port).
 *
 * - The configuration is kept in NSUserDefaults (suite "tls_servers"), keyed by "host_port".
 * - CA certificates are DER files in Application Support/tls/ca, named by their SHA-256.
 * - The PKCS#12 file and its password are kept in the Keychain (this device only).
 */
@interface JFTlsStore : NSObject

+ (instancetype)shared;

/// "host_port" for an https/wss URL (default port 443), nil for http or invalid URLs.
+ (nullable NSString *)endpointForURL:(nullable NSURL *)url;
+ (nullable NSString *)endpointForHost:(nullable NSString *)host port:(NSInteger)port;
+ (NSString *)sha256:(NSData *)data;
/// { sha256, subject, notBefore, notAfter } with the dates in ISO 8601 (missing when they cannot be read)
+ (NSDictionary *)infoForCertificate:(SecCertificateRef)certificate;

- (NSArray<NSString *> *)endpoints;
/// { ca: [ { sha256, subject } ], client: { subject, sha256 } | null }
- (NSDictionary *)configForEndpoint:(NSString *)endpoint;

/// Adds the CA certificates (PEM, possibly several, or DER). Returns their infos or nil and an error.
- (nullable NSArray<NSDictionary *> *)importCa:(NSData *)data endpoint:(NSString *)endpoint error:(NSError **)error;
- (void)removeCa:(NSString *)sha256 endpoint:(NSString *)endpoint;

/// Imports a PKCS#12 file. Returns { client: info, contained: [ { sha256, subject, der (base64) } ] }.
- (nullable NSDictionary *)importClientCertificate:(NSData *)data
                                          password:(NSString *)password
                                          endpoint:(NSString *)endpoint
                                             error:(NSError **)error;
- (void)removeClientCertificate:(NSString *)endpoint;

/// What a file contains: "certificate" (PEM or DER certificates), "pkcs12" or "unknown".
+ (NSString *)typeOfFile:(NSData *)data;

/// Opaque copy of the configuration of an endpoint, to undo an import that did not work.
- (NSDictionary *)snapshot:(NSString *)endpoint;
- (void)restore:(NSDictionary *)snapshot endpoint:(NSString *)endpoint;
/// Removes the CA certificates and the client certificate of the endpoint
- (void)clearEndpoint:(NSString *)endpoint;
- (void)clearAll;

/// { type, detail, time (ms), rejected (when a failed connection confirmed that the client certificate was rejected) }
- (nullable NSDictionary *)lastProblemForEndpoint:(NSString *)endpoint;
/**
 * Called when a request fails. A TLS error after a client certificate was sent means the server rejected it: the
 * last problem of the endpoint is marked as rejected. A lost connection or cancelled authentication only counts
 * right after the certificate was sent and before any response, otherwise it is a network problem.
 */
- (void)reportFailure:(nullable NSError *)error url:(nullable NSURL *)url responded:(BOOL)responded;
- (void)clearProblemForEndpoint:(NSString *)endpoint;

/**
 * Answers server trust and client certificate challenges with the configuration of the endpoint.
 * Returns NO without calling the completion when the challenge is not a TLS challenge.
 */
- (BOOL)handleChallenge:(NSURLAuthenticationChallenge *)challenge completion:(JFTlsChallengeCompletion)completion;

/// YES when the endpoint has any CA or client certificate.
- (BOOL)hasConfigurationForEndpoint:(NSString *)endpoint;

/**
 * Changes each time renewConnections is called. Sessions that are shared with other code compare it before a request
 * and replace themselves when it changed: resetting a session does not close its HTTP/3 connections.
 */
@property (atomic, readonly) NSUInteger connectionGeneration;
- (void)renewConnections;

@end

NS_ASSUME_NONNULL_END
