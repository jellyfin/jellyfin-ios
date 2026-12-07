/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/**
 * A local HTTP proxy for AVPlayer, which cannot use custom CAs or client certificates: AVFoundation does not pass
 * TLS challenges of https URLs to its resource loader delegate.
 *
 * The proxy listens on 127.0.0.1 only. Its URLs contain a random secret, other requests are refused. Requests are
 * forwarded with NSURLSession, whose TLS challenges are answered by JFTlsStore. Relative URLs (HLS playlists of
 * Jellyfin) resolve to the proxy as well.
 */
@interface JFTlsLoopbackProxy : NSObject

+ (instancetype)shared;

/// The proxy URL for an https URL, or nil when the proxy is not available.
- (nullable NSURL *)proxyURLForURL:(NSURL *)url;

/// Makes later requests use new connections, so changed certificates are used.
- (void)resetConnections;

@end

NS_ASSUME_NONNULL_END
