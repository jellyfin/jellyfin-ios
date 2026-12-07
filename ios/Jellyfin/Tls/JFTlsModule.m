/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

#import <React/RCTBridgeModule.h>
#import <React/RCTUtils.h>
#import <UIKit/UIKit.h>

#import "JFTlsLoopbackProxy.h"
#import "JFTlsStore.h"

/// JS access to the certificates of the app: NativeModules.JellyfinTls (see utils/Tls.ts).
@interface JFTlsModule : NSObject <RCTBridgeModule, UIDocumentPickerDelegate, NSURLSessionDelegate>
@property (nonatomic, copy) RCTPromiseResolveBlock pickResolve;
@property (nonatomic, weak) UIDocumentPickerViewController *picker;
@property (nonatomic, strong) NSURLSession *session;
/// token -> { endpoint, snapshot }: snapshots contain the private key, JS only gets the token
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSDictionary *> *snapshots;
@property (nonatomic, strong) NSMutableArray<NSString *> *snapshotTokens;
@end

/// Snapshots kept for undo, the oldest are dropped
static const NSUInteger JFMaxSnapshots = 20;

@implementation JFTlsModule

RCT_EXPORT_MODULE(JellyfinTls)

/**
 * Makes later requests use new connections after the certificates changed. Open connections were set up with the
 * old certificates. Resetting a session is not enough: it keeps its HTTP/3 connections, so the sessions are replaced.
 * React Native networking replaces its session before its next request (see JFTlsHooks). The web view cannot be
 * reset this way: its connections stay open until the app is restarted.
 */
- (void)resetConnections
{
  [[JFTlsStore shared] renewConnections];
  [[JFTlsLoopbackProxy shared] resetConnections];
  @synchronized (self) {
    [self.session finishTasksAndInvalidate];
    self.session = nil;
  }
}

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

static NSString *JFEndpoint(NSString *url, RCTPromiseRejectBlock reject)
{
  NSString *endpoint = [JFTlsStore endpointForURL:[NSURL URLWithString:url ?: @""]];
  if (endpoint == nil) reject(@"httpsOnly", @"Certificates can only be used with https:// servers", nil);
  return endpoint;
}

static void JFReject(RCTPromiseRejectBlock reject, NSError *error)
{
  reject(error.localizedDescription ?: @"unrecognized", error.localizedDescription, error);
}

RCT_EXPORT_METHOD(getConfig:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (endpoint) resolve([[JFTlsStore shared] configForEndpoint:endpoint]);
}

RCT_EXPORT_METHOD(listEndpoints:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  resolve([[JFTlsStore shared] endpoints]);
}

RCT_EXPORT_METHOD(importCa:(NSString *)url base64:(NSString *)base64 resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  NSData *data = [[NSData alloc] initWithBase64EncodedString:base64 ?: @"" options:NSDataBase64DecodingIgnoreUnknownCharacters];
  NSError *error;
  NSArray *infos = data ? [[JFTlsStore shared] importCa:data endpoint:endpoint error:&error] : nil;
  if (infos) [self resetConnections];
  if (infos) resolve(infos); else if (error) JFReject(reject, error); else reject(@"noCertificate", @"noCertificate", nil);
}

RCT_EXPORT_METHOD(removeCa:(NSString *)url sha256:(NSString *)sha256 resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  [[JFTlsStore shared] removeCa:sha256 endpoint:endpoint];
  [self resetConnections];
  resolve(nil);
}

RCT_EXPORT_METHOD(importClientCertificate:(NSString *)url
                  base64:(NSString *)base64
                  password:(NSString *)password
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  NSData *data = [[NSData alloc] initWithBase64EncodedString:base64 ?: @"" options:NSDataBase64DecodingIgnoreUnknownCharacters];
  if (data == nil) {
    reject(@"unrecognized", @"unrecognized", nil);
    return;
  }
  NSError *error;
  NSDictionary *result = [[JFTlsStore shared] importClientCertificate:data password:password endpoint:endpoint error:&error];
  if (result) [self resetConnections];
  if (result) resolve(result); else JFReject(reject, error);
}

RCT_EXPORT_METHOD(getFileType:(NSString *)base64 resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSData *data = [[NSData alloc] initWithBase64EncodedString:base64 ?: @"" options:NSDataBase64DecodingIgnoreUnknownCharacters];
  resolve(data ? [JFTlsStore typeOfFile:data] : @"unknown");
}

RCT_EXPORT_METHOD(removeClientCertificate:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  [[JFTlsStore shared] removeClientCertificate:endpoint];
  [self resetConnections];
  resolve(nil);
}

RCT_EXPORT_METHOD(snapshot:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  NSDictionary *snapshot = [[JFTlsStore shared] snapshot:endpoint];
  NSString *token = NSUUID.UUID.UUIDString;
  @synchronized (self) {
    if (self.snapshots == nil) {
      self.snapshots = [NSMutableDictionary new];
      self.snapshotTokens = [NSMutableArray new];
    }
    self.snapshots[token] = @{ @"endpoint": endpoint, @"snapshot": snapshot };
    [self.snapshotTokens addObject:token];
    while (self.snapshotTokens.count > JFMaxSnapshots) {
      [self.snapshots removeObjectForKey:self.snapshotTokens.firstObject];
      [self.snapshotTokens removeObjectAtIndex:0];
    }
  }
  resolve(@{ @"token": token });
}

RCT_EXPORT_METHOD(restore:(NSString *)url snapshot:(NSDictionary *)snapshot resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  NSString *token = [snapshot[@"token"] isKindOfClass:NSString.class] ? snapshot[@"token"] : @"";
  NSDictionary *saved;
  @synchronized (self) {
    saved = self.snapshots[token];
  }
  if (saved == nil || ![saved[@"endpoint"] isEqualToString:endpoint]) {
    reject(@"unknownSnapshot", @"The snapshot is unknown or belongs to another server", nil);
    return;
  }
  [[JFTlsStore shared] restore:saved[@"snapshot"] endpoint:endpoint];
  [self resetConnections];
  resolve(nil);
}

RCT_EXPORT_METHOD(clearEndpoint:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = JFEndpoint(url, reject);
  if (!endpoint) return;
  [[JFTlsStore shared] clearEndpoint:endpoint];
  [self resetConnections];
  resolve(nil);
}

RCT_EXPORT_METHOD(clearAll:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  [[JFTlsStore shared] clearAll];
  [self resetConnections];
  resolve(nil);
}

RCT_EXPORT_METHOD(getLastProblem:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = [JFTlsStore endpointForURL:[NSURL URLWithString:url ?: @""]];
  resolve(endpoint ? [[JFTlsStore shared] lastProblemForEndpoint:endpoint] : nil);
}

RCT_EXPORT_METHOD(clearProblem:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSString *endpoint = [JFTlsStore endpointForURL:[NSURL URLWithString:url ?: @""]];
  if (endpoint) [[JFTlsStore shared] clearProblemForEndpoint:endpoint];
  resolve(nil);
}

#pragma mark - Files

RCT_EXPORT_METHOD(pickFile:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  dispatch_async(dispatch_get_main_queue(), ^{
    if (self.pickResolve != nil) {
      UIDocumentPickerViewController *open = self.picker;
      if (open != nil && (open.presentingViewController != nil || open.isBeingPresented)) {
        reject(@"busy", @"A file picker is already open", nil);
        return;
      }
      // UIKit did not show the previous picker: end that request instead of refusing this one
      RCTPromiseResolveBlock stale = self.pickResolve;
      self.pickResolve = nil;
      stale(nil);
    }
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initWithDocumentTypes:@[ @"public.item" ]
                                                                                                    inMode:UIDocumentPickerModeImport];
    picker.delegate = self;
    self.picker = picker;
    self.pickResolve = resolve;
    [self presentPicker:picker attempt:0 reject:reject];
  });
}

/// Presents the picker once the alert that asked for the file is dismissed. The first picker after the app starts
/// can take more than a second to appear, so there is no time limit once it is presented.
- (void)presentPicker:(UIDocumentPickerViewController *)picker attempt:(NSInteger)attempt reject:(RCTPromiseRejectBlock)reject
{
  UIViewController *presenter = RCTPresentedViewController();
  if (presenter == nil || presenter.isBeingDismissed || presenter.isBeingPresented) {
    if (attempt < 20) {
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.1 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self presentPicker:picker attempt:attempt + 1 reject:reject];
      });
      return;
    }
    self.pickResolve = nil;
    reject(@"noPresenter", @"Unable to show the file picker", nil);
    return;
  }
  [presenter presentViewController:picker animated:YES completion:nil];
}

- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls
{
  RCTPromiseResolveBlock resolve = self.pickResolve;
  self.pickResolve = nil;
  NSURL *url = urls.firstObject;
  BOOL scoped = [url startAccessingSecurityScopedResource];
  NSData *data = url ? [NSData dataWithContentsOfURL:url] : nil;
  if (scoped) [url stopAccessingSecurityScopedResource];
  if (resolve) resolve(data ? @{ @"name": url.lastPathComponent ?: @"", @"base64": [data base64EncodedStringWithOptions:0] } : nil);
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller
{
  RCTPromiseResolveBlock resolve = self.pickResolve;
  self.pickResolve = nil;
  if (resolve) resolve(nil);
}

RCT_EXPORT_METHOD(downloadFile:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSURL *nsurl = [NSURL URLWithString:url ?: @""];
  if (nsurl == nil || nsurl.scheme == nil) {
    reject(@"invalidUrl", @"Invalid URL", nil);
    return;
  }
  @synchronized (self) {
    if (self.session == nil) {
      NSURLSessionConfiguration *configuration = [NSURLSessionConfiguration ephemeralSessionConfiguration];
      configuration.timeoutIntervalForRequest = 15;
      self.session = [NSURLSession sessionWithConfiguration:configuration delegate:self delegateQueue:nil];
    }
  }
  [[self.session dataTaskWithURL:nsurl completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
    if (error != nil || data == nil) {
      reject(@"downloadFailed", error.localizedDescription ?: @"No data", error);
    } else if (status != 0 && (status < 200 || status >= 300)) {
      reject(@"downloadFailed", [NSString stringWithFormat:@"HTTP %ld", (long)status], nil);
    } else {
      resolve(@{ @"name": nsurl.lastPathComponent ?: @"", @"base64": [data base64EncodedStringWithOptions:0] });
    }
  }] resume];
}

- (void)URLSession:(NSURLSession *)session
    didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
      completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))completionHandler
{
  if (![[JFTlsStore shared] handleChallenge:challenge completion:completionHandler]) {
    completionHandler(NSURLSessionAuthChallengePerformDefaultHandling, nil);
  }
}

@end
