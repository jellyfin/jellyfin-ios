/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

#import "JFTlsLoopbackProxy.h"

#import <Network/Network.h>

#import "JFTlsStore.h"

static const NSUInteger JFMaxHeaderBytes = 64 * 1024;
/// Upstream reading pauses while this much data waits to be sent to the player
static const NSUInteger JFHighWater = 4 * 1024 * 1024;
static const NSUInteger JFLowWater = 1024 * 1024;

/// One request of the player: the local connection and the upstream task. Only used on the queue of the proxy.
@interface JFTlsProxyExchange : NSObject
@property (nonatomic, strong) nw_connection_t connection;
@property (nonatomic, strong) NSURLSessionDataTask *task;
@property (nonatomic) NSUInteger pending;
@property (nonatomic) BOOL suspended;
@property (nonatomic) BOOL responded;
@property (nonatomic) BOOL closed;
@end

@implementation JFTlsProxyExchange
@end

@interface JFTlsLoopbackProxy () <NSURLSessionDataDelegate>
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic, strong) nw_listener_t listener;
@property (nonatomic) uint16_t port;
@property (nonatomic, copy) NSString *secret;
/// Index in the proxy URL -> "https://host:port"
@property (nonatomic, strong) NSMutableArray<NSString *> *origins;
@property (nonatomic, strong) NSURLSession *session;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, JFTlsProxyExchange *> *exchanges;
@end

@implementation JFTlsLoopbackProxy

/// Requests of the current and of replaced sessions are kept together: task identifiers are only unique per session
static NSValue *JFTaskKey(NSURLSessionTask *task)
{
  return [NSValue valueWithNonretainedObject:task];
}

+ (instancetype)shared
{
  static JFTlsLoopbackProxy *shared;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    shared = [JFTlsLoopbackProxy new];
  });
  return shared;
}

- (instancetype)init
{
  if ((self = [super init])) {
    _queue = dispatch_queue_create("org.jellyfin.tls.proxy", DISPATCH_QUEUE_SERIAL);
    _origins = [NSMutableArray new];
    _exchanges = [NSMutableDictionary new];
    uint8_t bytes[16];
    if (SecRandomCopyBytes(kSecRandomDefault, sizeof(bytes), bytes) != errSecSuccess) {
      arc4random_buf(bytes, sizeof(bytes));
    }
    NSMutableString *secret = [NSMutableString new];
    for (size_t i = 0; i < sizeof(bytes); i++) [secret appendFormat:@"%02x", bytes[i]];
    _secret = secret;

    NSOperationQueue *delegateQueue = [NSOperationQueue new];
    delegateQueue.maxConcurrentOperationCount = 1;
    delegateQueue.underlyingQueue = _queue;
    NSURLSessionConfiguration *configuration = [NSURLSessionConfiguration defaultSessionConfiguration];
    configuration.URLCache = nil;
    configuration.HTTPShouldSetCookies = NO;
    configuration.timeoutIntervalForRequest = 60;
    _session = [NSURLSession sessionWithConfiguration:configuration delegate:self delegateQueue:delegateQueue];
  }
  return self;
}

#pragma mark - Listener

/// Must not be called on the queue of the proxy.
- (BOOL)startIfNeeded
{
  @synchronized (self) {
    if (self.port != 0) return YES;

    nw_parameters_t parameters = nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, NW_PARAMETERS_DEFAULT_CONFIGURATION);
    nw_parameters_set_local_endpoint(parameters, nw_endpoint_create_host("127.0.0.1", "0"));
    nw_listener_t listener = nw_listener_create(parameters);
    if (listener == nil) return NO;

    dispatch_semaphore_t settled = dispatch_semaphore_create(0);
    __block BOOL signalled = NO;
    __weak typeof(self) weakSelf = self;
    nw_listener_set_queue(listener, self.queue);
    nw_listener_set_state_changed_handler(listener, ^(nw_listener_state_t state, nw_error_t error) {
      if (state == nw_listener_state_ready || state == nw_listener_state_failed || state == nw_listener_state_cancelled) {
        if (state == nw_listener_state_ready) {
          weakSelf.port = nw_listener_get_port(listener);
        } else {
          NSLog(@"[JFTls] Loopback proxy stopped (%d)", error ? nw_error_get_error_code(error) : 0);
          weakSelf.port = 0;
          weakSelf.listener = nil;
        }
        if (!signalled) {
          signalled = YES;
          dispatch_semaphore_signal(settled);
        }
      }
    });
    nw_listener_set_new_connection_handler(listener, ^(nw_connection_t connection) {
      [weakSelf accept:connection];
    });
    self.listener = listener;
    nw_listener_start(listener);
    dispatch_semaphore_wait(settled, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
    if (self.port == 0) {
      nw_listener_cancel(listener);
      return NO;
    }
    NSLog(@"[JFTls] Loopback proxy for the player on 127.0.0.1:%u", self.port);
    return YES;
  }
}

- (NSURL *)proxyURLForURL:(NSURL *)url
{
  if (![url.scheme.lowercaseString isEqualToString:@"https"] || url.host.length == 0 || ![self startIfNeeded]) return nil;

  NSURLComponents *components = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
  NSString *host = [url.host containsString:@":"] ? [NSString stringWithFormat:@"[%@]", url.host] : url.host;
  NSString *origin = [NSString stringWithFormat:@"https://%@:%ld", host, (long)(url.port.integerValue ?: 443)];
  NSUInteger index;
  // Not the lock of startIfNeeded: it waits for the queue, where requests read the origins
  @synchronized (self.origins) {
    index = [self.origins indexOfObject:origin];
    if (index == NSNotFound) {
      [self.origins addObject:origin];
      index = self.origins.count - 1;
    }
  }
  NSString *path = components.percentEncodedPath.length > 0 ? components.percentEncodedPath : @"/";
  NSString *query = components.percentEncodedQuery != nil ? [@"?" stringByAppendingString:components.percentEncodedQuery] : @"";
  return [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%u/%@/%lu%@%@", self.port, self.secret, (unsigned long)index, path, query]];
}

#pragma mark - Local connections

- (void)accept:(nw_connection_t)connection
{
  JFTlsProxyExchange *exchange = [JFTlsProxyExchange new];
  exchange.connection = connection;
  __weak typeof(self) weakSelf = self;
  nw_connection_set_queue(connection, self.queue);
  nw_connection_set_state_changed_handler(connection, ^(nw_connection_state_t state, nw_error_t error) {
    if (state == nw_connection_state_failed || state == nw_connection_state_cancelled) {
      [weakSelf finish:exchange];
    }
  });
  nw_connection_start(connection);
  [self receiveHeaderOf:exchange into:[NSMutableData new]];
}

- (void)receiveHeaderOf:(JFTlsProxyExchange *)exchange into:(NSMutableData *)buffer
{
  __weak typeof(self) weakSelf = self;
  nw_connection_receive(exchange.connection, 1, (uint32_t)JFMaxHeaderBytes, ^(dispatch_data_t content, nw_content_context_t context, bool isComplete, nw_error_t error) {
    if (content != nil) [buffer appendData:(NSData *)content];
    NSRange end = [buffer rangeOfData:[@"\r\n\r\n" dataUsingEncoding:NSASCIIStringEncoding] options:0 range:NSMakeRange(0, buffer.length)];
    if (end.location != NSNotFound) {
      NSString *header = [[NSString alloc] initWithData:[buffer subdataWithRange:NSMakeRange(0, end.location)] encoding:NSISOLatin1StringEncoding];
      [weakSelf handleRequest:header exchange:exchange];
    } else if (error != nil || isComplete || buffer.length > JFMaxHeaderBytes) {
      [weakSelf finish:exchange];
    } else {
      [weakSelf receiveHeaderOf:exchange into:buffer];
    }
  });
}

- (void)handleRequest:(NSString *)header exchange:(JFTlsProxyExchange *)exchange
{
  NSArray<NSString *> *lines = [header componentsSeparatedByString:@"\r\n"];
  NSArray<NSString *> *requestLine = [lines.firstObject componentsSeparatedByString:@" "];
  if (requestLine.count < 3) return [self respondWithStatus:400 exchange:exchange];
  NSString *method = requestLine[0];
  if (![method isEqualToString:@"GET"] && ![method isEqualToString:@"HEAD"]) return [self respondWithStatus:405 exchange:exchange];

  // /<secret>/<origin index>/<path and query of the server>
  NSString *prefix = [NSString stringWithFormat:@"/%@/", self.secret];
  NSString *target = requestLine[1];
  if (![target hasPrefix:prefix]) return [self respondWithStatus:404 exchange:exchange];
  NSString *rest = [target substringFromIndex:prefix.length];
  NSRange slash = [rest rangeOfString:@"/"];
  if (slash.location == NSNotFound) return [self respondWithStatus:404 exchange:exchange];
  NSInteger index = [rest substringToIndex:slash.location].integerValue;
  NSString *origin;
  @synchronized (self.origins) {
    origin = index >= 0 && index < (NSInteger)self.origins.count ? self.origins[index] : nil;
  }
  NSURL *url = origin ? [NSURL URLWithString:[origin stringByAppendingString:[rest substringFromIndex:slash.location]]] : nil;
  if (url == nil) return [self respondWithStatus:404 exchange:exchange];

  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
  request.HTTPMethod = method;
  NSSet *skipped = [NSSet setWithArray:@[ @"host", @"connection", @"keep-alive", @"proxy-connection", @"accept-encoding", @"upgrade", @"te", @"transfer-encoding", @"content-length" ]];
  for (NSUInteger i = 1; i < lines.count; i++) {
    NSRange colon = [lines[i] rangeOfString:@":"];
    if (colon.location == NSNotFound) continue;
    NSString *name = [[lines[i] substringToIndex:colon.location] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    NSString *value = [[lines[i] substringFromIndex:colon.location + 1] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if (name.length == 0 || [skipped containsObject:name.lowercaseString]) continue;
    [request addValue:value forHTTPHeaderField:name];
  }
  // Byte ranges must match what the server sends
  [request setValue:@"identity" forHTTPHeaderField:@"Accept-Encoding"];

  NSURLSessionDataTask *task = [self.session dataTaskWithRequest:request];
  exchange.task = task;
  self.exchanges[JFTaskKey(task)] = exchange;
  [task resume];
}

- (void)respondWithStatus:(NSInteger)status exchange:(JFTlsProxyExchange *)exchange
{
  exchange.responded = YES;
  NSString *response = [NSString stringWithFormat:@"HTTP/1.1 %ld %@\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", (long)status, [self reasonForStatus:status]];
  [self send:[response dataUsingEncoding:NSASCIIStringEncoding] exchange:exchange];
  [self complete:exchange];
}

- (NSString *)reasonForStatus:(NSInteger)status
{
  switch (status) {
    case 200: return @"OK";
    case 206: return @"Partial Content";
    case 400: return @"Bad Request";
    case 404: return @"Not Found";
    case 405: return @"Method Not Allowed";
    case 502: return @"Bad Gateway";
    default: return @"Status";
  }
}

- (void)send:(NSData *)data exchange:(JFTlsProxyExchange *)exchange
{
  if (exchange.closed || data.length == 0) return;
  NSUInteger length = data.length;
  exchange.pending += length;
  dispatch_data_t content = dispatch_data_create(data.bytes, length, self.queue, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
  __weak typeof(self) weakSelf = self;
  nw_connection_send(exchange.connection, content, NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT, false, ^(nw_error_t error) {
    exchange.pending -= length;
    if (error != nil) {
      [weakSelf finish:exchange];
    } else if (exchange.suspended && exchange.pending < JFLowWater) {
      exchange.suspended = NO;
      [exchange.task resume];
    }
  });
}

/// Ends the response after the data sent so far.
- (void)complete:(JFTlsProxyExchange *)exchange
{
  if (exchange.closed) return;
  __weak typeof(self) weakSelf = self;
  nw_connection_send(exchange.connection, NULL, NW_CONNECTION_FINAL_MESSAGE_CONTEXT, true, ^(nw_error_t error) {
    [weakSelf finish:exchange];
  });
}

- (void)finish:(JFTlsProxyExchange *)exchange
{
  if (exchange.closed) return;
  exchange.closed = YES;
  if (exchange.task != nil) {
    [self.exchanges removeObjectForKey:JFTaskKey(exchange.task)];
    [exchange.task cancel];
  }
  nw_connection_cancel(exchange.connection);
}

#pragma mark - Upstream

- (void)URLSession:(NSURLSession *)session
                   task:(NSURLSessionTask *)task
    didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
      completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))completionHandler
{
  if (![[JFTlsStore shared] handleChallenge:challenge completion:completionHandler]) {
    completionHandler(NSURLSessionAuthChallengePerformDefaultHandling, nil);
  }
}

- (void)URLSession:(NSURLSession *)session
              dataTask:(NSURLSessionDataTask *)dataTask
    didReceiveResponse:(NSURLResponse *)response
     completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler
{
  JFTlsProxyExchange *exchange = self.exchanges[JFTaskKey(dataTask)];
  if (exchange == nil || exchange.closed || ![response isKindOfClass:NSHTTPURLResponse.class]) {
    completionHandler(NSURLSessionResponseCancel);
    return;
  }
  NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
#if DEBUG
  // Path only: the query contains the access token
  NSLog(@"[JFTls] Player via loopback proxy: %@ %@%@ -> %ld (%@)", dataTask.originalRequest.HTTPMethod, dataTask.originalRequest.URL.host,
        dataTask.originalRequest.URL.path, (long)http.statusCode, [dataTask.originalRequest valueForHTTPHeaderField:@"Range"] ?: @"no range");
#endif
  NSMutableString *head = [NSMutableString stringWithFormat:@"HTTP/1.1 %ld %@\r\n", (long)http.statusCode, [self reasonForStatus:http.statusCode]];
  NSDictionary *headers = http.allHeaderFields;
  NSString *encoding = nil;
  for (NSString *name in headers) {
    if ([name caseInsensitiveCompare:@"Content-Encoding"] == NSOrderedSame) encoding = headers[name];
  }
  // NSURLSession decodes compressed bodies, then the length of the server no longer applies
  BOOL decoded = encoding.length > 0 && [encoding caseInsensitiveCompare:@"identity"] != NSOrderedSame;
  NSSet *skipped = [NSSet setWithArray:@[ @"connection", @"keep-alive", @"transfer-encoding", @"content-encoding" ]];
  for (NSString *name in headers) {
    NSString *lower = name.lowercaseString;
    if ([skipped containsObject:lower] || (decoded && [lower isEqualToString:@"content-length"])) continue;
    [head appendFormat:@"%@: %@\r\n", name, headers[name]];
  }
  [head appendString:@"Connection: close\r\n\r\n"];
  exchange.responded = YES;
  [self send:[head dataUsingEncoding:NSUTF8StringEncoding] exchange:exchange];
  completionHandler(NSURLSessionResponseAllow);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask didReceiveData:(NSData *)data
{
  JFTlsProxyExchange *exchange = self.exchanges[JFTaskKey(dataTask)];
  if (exchange == nil || exchange.closed) return;
  [self send:data exchange:exchange];
  if (exchange.pending > JFHighWater && !exchange.suspended) {
    exchange.suspended = YES;
    [dataTask suspend];
  }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error
{
  JFTlsProxyExchange *exchange = self.exchanges[JFTaskKey(task)];
  if (exchange == nil) return;
  [self.exchanges removeObjectForKey:JFTaskKey(task)];
  exchange.task = nil;
  if (error != nil) {
    NSLog(@"[JFTls] Player request to %@ failed: %@", task.originalRequest.URL.host, error.localizedDescription);
    [[JFTlsStore shared] reportFailure:error url:task.originalRequest.URL responded:task.response != nil];
  }
  if (!exchange.responded) {
    [self respondWithStatus:502 exchange:exchange];
  } else if (error != nil) {
    [self finish:exchange];
  } else {
    [self complete:exchange];
  }
}

- (void)resetConnections
{
  // Resetting keeps HTTP/3 connections open: use a new session. Running streams finish on the old one.
  dispatch_async(self.queue, ^{
    NSURLSession *old = self.session;
    self.session = [NSURLSession sessionWithConfiguration:old.configuration delegate:self delegateQueue:old.delegateQueue];
    [old finishTasksAndInvalidate];
  });
}

@end
