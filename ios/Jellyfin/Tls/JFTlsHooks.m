/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

#import <AVFoundation/AVFoundation.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

#import "JFTlsLoopbackProxy.h"
#import "JFTlsStore.h"

/**
 * Routes the TLS challenges of the network stacks used by the app through JFTlsStore:
 * - react-native-webview (WKWebView navigation delegate)
 * - React Native networking (fetch, XHR, axios / Jellyfin SDK, images)
 * - Downloads (expo-file-system)
 * - AVURLAsset (expo-av native player): AVFoundation does not pass TLS challenges of https URLs to the app, so
 *   assets of servers with certificates are loaded through JFTlsLoopbackProxy.
 *
 * The hooks are installed at load time, so node_modules stays unchanged.
 */
@interface JFTlsHooks : NSObject
@end

@implementation JFTlsHooks

/// Replaces the method of the class itself, or adds it when only a superclass (or nobody) implements it.
static IMP JFReplaceMethod(Class cls, SEL selector, id block, const char *types)
{
  IMP replacement = imp_implementationWithBlock(block);
  Method inherited = class_getInstanceMethod(cls, selector);
  IMP original = inherited ? method_getImplementation(inherited) : NULL;
  if (!class_addMethod(cls, selector, replacement, types)) {
    original = method_setImplementation(class_getInstanceMethod(cls, selector), replacement);
  }
  return original;
}

+ (void)load
{
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    [self hookWebView];
    [self hookURLSessionDelegate:NSClassFromString(@"RCTHTTPRequestHandler")];
    [self hookRequestHandlerSession];
    // Downloads (expo-file-system)
    [self hookURLSessionDelegate:NSClassFromString(@"EXSessionTaskDispatcher")];
    [self hookAVURLAsset];
  });
}

+ (void)hookWebView
{
  Class cls = NSClassFromString(@"RNCWebView");
  if (cls == nil) {
    NSLog(@"[JFTls] RNCWebView not found, the web view uses the system TLS settings");
    return;
  }
  SEL selector = @selector(webView:didReceiveAuthenticationChallenge:completionHandler:);
  __block IMP original = NULL;
  original = JFReplaceMethod(cls, selector, ^(id self, WKWebView *webView, NSURLAuthenticationChallenge *challenge, JFTlsChallengeCompletion completion) {
    NSURLProtectionSpace *space = challenge.protectionSpace;
    NSString *endpoint = [JFTlsStore endpointForHost:space.host port:space.port];
    BOOL isClient = [space.authenticationMethod isEqualToString:NSURLAuthenticationMethodClientCertificate];
    // Server trust without imported CAs and basic auth keep the behaviour of react-native-webview
    BOOL ours = isClient || (endpoint != nil && [[JFTlsStore shared] hasConfigurationForEndpoint:endpoint]);
    if (ours && [[JFTlsStore shared] handleChallenge:challenge completion:completion]) return;
    if (original != NULL) {
      ((void (*)(id, SEL, WKWebView *, NSURLAuthenticationChallenge *, JFTlsChallengeCompletion))original)(self, selector, webView, challenge, completion);
    } else {
      completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    }
  }, "v@:@@@?");
}

+ (void)hookURLSessionDelegate:(Class)cls
{
  if (cls == nil) return;
  SEL selector = @selector(URLSession:task:didReceiveChallenge:completionHandler:);
  __block IMP original = NULL;
  original = JFReplaceMethod(cls, selector, ^(id self, NSURLSession *session, NSURLSessionTask *task, NSURLAuthenticationChallenge *challenge, JFTlsChallengeCompletion completion) {
    if ([[JFTlsStore shared] handleChallenge:challenge completion:completion]) return;
    if (original != NULL) {
      ((void (*)(id, SEL, NSURLSession *, NSURLSessionTask *, NSURLAuthenticationChallenge *, JFTlsChallengeCompletion))original)(self, selector, session, task, challenge, completion);
    } else {
      completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    }
  }, "v@:@@@@?");

  // Failed requests tell whether a client certificate that was sent got rejected
  SEL completeSelector = @selector(URLSession:task:didCompleteWithError:);
  __block IMP originalComplete = NULL;
  originalComplete = JFReplaceMethod(cls, completeSelector, ^(id self, NSURLSession *session, NSURLSessionTask *task, NSError *error) {
    if (error != nil) [[JFTlsStore shared] reportFailure:error url:task.originalRequest.URL responded:task.response != nil];
    if (originalComplete != NULL) {
      ((void (*)(id, SEL, NSURLSession *, NSURLSessionTask *, NSError *))originalComplete)(self, completeSelector, session, task, error);
    }
  }, "v@:@@@");
}

/**
 * React Native networking keeps one NSURLSession. After the certificates change it is replaced before the next request:
 * its open connections (HTTP/3 too) were set up with the old certificates. Requests that are running finish on the old
 * session. Images send requests from another queue, so the old session is only invalidated a while later: a request
 * that read it just before the swap can still create its task.
 */
+ (void)hookRequestHandlerSession
{
  Class cls = NSClassFromString(@"RCTHTTPRequestHandler");
  Ivar ivar = cls ? class_getInstanceVariable(cls, "_session") : NULL;
  if (ivar == NULL) {
    NSLog(@"[JFTls] RCTHTTPRequestHandler session not found, removed certificates may work until the app restarts");
    return;
  }
  static const void *generationKey = &generationKey;
  SEL selector = NSSelectorFromString(@"sendRequest:withDelegate:");
  __block IMP original = NULL;
  original = JFReplaceMethod(cls, selector, ^id(id self, NSURLRequest *request, id delegate) {
    @synchronized (self) {
      NSUInteger generation = [JFTlsStore shared].connectionGeneration;
      NSNumber *seen = objc_getAssociatedObject(self, generationKey);
      NSURLSession *old = object_getIvar(self, ivar);
      if (seen != nil && seen.unsignedIntegerValue != generation && old != nil) {
        NSURLSession *fresh = [NSURLSession sessionWithConfiguration:old.configuration
                                                            delegate:self
                                                       delegateQueue:old.delegateQueue];
        object_setIvar(self, ivar, fresh);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
          [old finishTasksAndInvalidate];
        });
      }
      objc_setAssociatedObject(self, generationKey, @(generation), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    return ((id (*)(id, SEL, NSURLRequest *, id))original)(self, selector, request, delegate);
  }, "@@:@@");
}

+ (void)hookAVURLAsset
{
  SEL selector = @selector(initWithURL:options:);
  __block IMP original = NULL;
  original = JFReplaceMethod(AVURLAsset.class, selector, ^id(id self, NSURL *url, NSDictionary *options) {
    NSString *endpoint = [JFTlsStore endpointForURL:url];
    if (endpoint != nil && [[JFTlsStore shared] hasConfigurationForEndpoint:endpoint]) {
      NSURL *proxied = [[JFTlsLoopbackProxy shared] proxyURLForURL:url];
      if (proxied != nil) url = proxied;
    }
    return ((id (*)(id, SEL, NSURL *, NSDictionary *))original)(self, selector, url, options);
  }, "@@:@@");
}

@end
