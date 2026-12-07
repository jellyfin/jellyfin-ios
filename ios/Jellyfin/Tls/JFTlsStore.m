/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

#import "JFTlsStore.h"

#import <CommonCrypto/CommonDigest.h>

NSString *const JFTlsProblemUntrusted = @"untrusted";
NSString *const JFTlsProblemExpired = @"expired";
NSString *const JFTlsProblemNotYetValid = @"notYetValid";
NSString *const JFTlsProblemHostnameMismatch = @"hostnameMismatch";
NSString *const JFTlsProblemRejectedByIos = @"rejectedByIos";
NSString *const JFTlsProblemClientCertificateRequired = @"clientCertificateRequired";
NSString *const JFTlsProblemClientCertificateUnavailable = @"clientCertificateUnavailable";
NSString *const JFTlsProblemClientCertificateSent = @"clientCertificateSent";
NSString *const JFTlsProblemClientCertificateExpired = @"clientCertificateExpired";

static NSString *const JFTlsErrorDomain = @"org.jellyfin.tls";
static NSString *const JFTlsKeychainService = @"org.jellyfin.tls";
static NSString *const JFTlsDefaultsSuite = @"tls_servers";
/// Seconds after sending a client certificate in which a lost connection means that the server rejected it
static const double JFTlsRejectionDelay = 10;

@interface JFTlsStore ()
@property (atomic, readwrite) NSUInteger connectionGeneration;
@property (nonatomic, strong) NSUserDefaults *defaults;
@property (nonatomic, strong) NSURL *caDirectory;
/// endpoint -> @{ @"identity": SecIdentityRef, @"chain": NSArray<SecCertificateRef> (without the leaf) }
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSDictionary *> *identityCache;
@property (nonatomic, strong) NSMutableDictionary<NSString *, id> *caCache;
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSDictionary *> *problems;
/// message -> time it was last logged, to log problems repeated on every connection once a minute
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSDate *> *logged;
@end

@implementation JFTlsStore

+ (instancetype)shared
{
  static JFTlsStore *shared;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    shared = [JFTlsStore new];
  });
  return shared;
}

- (instancetype)init
{
  if ((self = [super init])) {
    _defaults = [[NSUserDefaults alloc] initWithSuiteName:JFTlsDefaultsSuite];
    NSURL *support = [[NSFileManager defaultManager] URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
    _caDirectory = [support URLByAppendingPathComponent:@"tls/ca" isDirectory:YES];
    _identityCache = [NSMutableDictionary new];
    _caCache = [NSMutableDictionary new];
    _problems = [NSMutableDictionary new];
  }
  return self;
}

#pragma mark - Endpoints

+ (NSString *)endpointForURL:(NSURL *)url
{
  NSString *scheme = url.scheme.lowercaseString;
  if (![scheme isEqualToString:@"https"] && ![scheme isEqualToString:@"wss"]) {
    return nil;
  }
  return [self endpointForHost:url.host port:url.port.integerValue];
}

+ (NSString *)endpointForHost:(NSString *)host port:(NSInteger)port
{
  NSString *value = [[host stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet] lowercaseString];
  if ([value hasPrefix:@"["] && [value hasSuffix:@"]"]) {
    value = [value substringWithRange:NSMakeRange(1, value.length - 2)];
  }
  while ([value hasSuffix:@"."]) {
    value = [value substringToIndex:value.length - 1];
  }
  if (value.length == 0 || port > 65535) {
    return nil;
  }
  return [NSString stringWithFormat:@"%@_%ld", value, (long)(port <= 0 ? 443 : port)];
}

#pragma mark - Certificates

+ (NSString *)sha256:(NSData *)data
{
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    [hex appendFormat:@"%02x", digest[i]];
  }
  return hex;
}

+ (NSDictionary *)infoForCertificate:(SecCertificateRef)certificate
{
  NSData *der = CFBridgingRelease(SecCertificateCopyData(certificate));
  NSString *subject = CFBridgingRelease(SecCertificateCopySubjectSummary(certificate));
  NSMutableDictionary *info = [@{ @"sha256": [self sha256:der], @"subject": subject ?: @"" } mutableCopy];
  NSArray<NSDate *> *validity = [self validityOfCertificate:certificate];
  if (validity.count == 2) {
    info[@"notBefore"] = [self iso8601:validity[0]];
    info[@"notAfter"] = [self iso8601:validity[1]];
  }
  return info;
}

/// PEM (one or more CERTIFICATE blocks, text around them is ignored) or a single DER certificate.
+ (NSArray *)parseCertificates:(NSData *)data
{
  NSMutableArray *certificates = [NSMutableArray new];
  NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  if (text != nil && [text containsString:@"-----BEGIN"]) {
    NSScanner *scanner = [NSScanner scannerWithString:text];
    while (!scanner.isAtEnd) {
      if (![scanner scanUpToString:@"-----BEGIN CERTIFICATE-----" intoString:nil] && scanner.isAtEnd) break;
      if (![scanner scanString:@"-----BEGIN CERTIFICATE-----" intoString:nil]) break;
      NSString *body = nil;
      if (![scanner scanUpToString:@"-----END CERTIFICATE-----" intoString:&body]) break;
      [scanner scanString:@"-----END CERTIFICATE-----" intoString:nil];
      NSData *der = [[NSData alloc] initWithBase64EncodedString:body options:NSDataBase64DecodingIgnoreUnknownCharacters];
      SecCertificateRef certificate = der ? SecCertificateCreateWithData(NULL, (__bridge CFDataRef)der) : NULL;
      if (certificate != NULL) {
        [certificates addObject:CFBridgingRelease(certificate)];
      }
    }
    return certificates;
  }

  SecCertificateRef certificate = SecCertificateCreateWithData(NULL, (__bridge CFDataRef)data);
  if (certificate != NULL) {
    [certificates addObject:CFBridgingRelease(certificate)];
  }
  return certificates;
}

- (NSString *)addCertificate:(SecCertificateRef)certificate
{
  NSData *der = CFBridgingRelease(SecCertificateCopyData(certificate));
  NSString *fingerprint = [JFTlsStore sha256:der];
  [[NSFileManager defaultManager] createDirectoryAtURL:self.caDirectory withIntermediateDirectories:YES attributes:nil error:nil];
  [der writeToURL:[self caFileForFingerprint:fingerprint] atomically:YES];
  self.caCache[fingerprint] = (__bridge id)certificate;
  return fingerprint;
}

- (NSURL *)caFileForFingerprint:(NSString *)fingerprint
{
  return [self.caDirectory URLByAppendingPathComponent:[fingerprint stringByAppendingString:@".der"]];
}

- (id)certificateForFingerprint:(NSString *)fingerprint
{
  id cached = self.caCache[fingerprint];
  if (cached != nil) return cached;
  NSData *der = [NSData dataWithContentsOfURL:[self caFileForFingerprint:fingerprint]];
  SecCertificateRef certificate = der ? SecCertificateCreateWithData(NULL, (__bridge CFDataRef)der) : NULL;
  if (certificate == NULL) {
    NSLog(@"[JFTls] Unable to read stored CA certificate %@", fingerprint);
    return nil;
  }
  id value = CFBridgingRelease(certificate);
  self.caCache[fingerprint] = value;
  return value;
}

- (NSArray *)caCertificatesForEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    NSMutableArray *certificates = [NSMutableArray new];
    for (NSString *fingerprint in [self storedConfig:endpoint][@"ca"]) {
      id certificate = [self certificateForFingerprint:fingerprint];
      if (certificate != nil) [certificates addObject:certificate];
    }
    return certificates;
  }
}

- (void)removeUnusedCertificates
{
  NSMutableSet *used = [NSMutableSet new];
  for (NSString *endpoint in [self endpoints]) {
    [used addObjectsFromArray:[self storedConfig:endpoint][@"ca"] ?: @[]];
  }
  NSArray *files = [[NSFileManager defaultManager] contentsOfDirectoryAtURL:self.caDirectory includingPropertiesForKeys:nil options:0 error:nil];
  for (NSURL *file in files) {
    NSString *fingerprint = file.lastPathComponent.stringByDeletingPathExtension;
    if (![used containsObject:fingerprint]) {
      [[NSFileManager defaultManager] removeItemAtURL:file error:nil];
      [self.caCache removeObjectForKey:fingerprint];
    }
  }
}

#pragma mark - Configuration

- (NSArray<NSString *> *)endpoints
{
  NSDictionary *domain = [self.defaults persistentDomainForName:JFTlsDefaultsSuite];
  NSMutableArray *endpoints = [NSMutableArray new];
  for (NSString *key in domain) {
    if ([domain[key] isKindOfClass:NSDictionary.class]) [endpoints addObject:key];
  }
  return endpoints;
}

/// { ca: [fingerprint], client: subject } as stored.
- (NSDictionary *)storedConfig:(NSString *)endpoint
{
  NSDictionary *config = [self.defaults dictionaryForKey:endpoint];
  return config ?: @{};
}

- (void)setStoredConfig:(NSDictionary *)config endpoint:(NSString *)endpoint
{
  NSArray *ca = config[@"ca"];
  if (ca.count == 0 && config[@"client"] == nil) {
    [self.defaults removeObjectForKey:endpoint];
  } else {
    [self.defaults setObject:config forKey:endpoint];
  }
  [self removeUnusedCertificates];
}

- (BOOL)hasConfigurationForEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    return [self.defaults dictionaryForKey:endpoint] != nil;
  }
}

- (NSDictionary *)configForEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    NSDictionary *stored = [self storedConfig:endpoint];
    NSMutableArray *ca = [NSMutableArray new];
    for (NSString *fingerprint in stored[@"ca"]) {
      id certificate = [self certificateForFingerprint:fingerprint];
      if (certificate != nil) [ca addObject:[JFTlsStore infoForCertificate:(__bridge SecCertificateRef)certificate]];
    }
    NSDictionary *identity = [self identityForEndpoint:endpoint];
    id client = [NSNull null];
    if (identity != nil) {
      SecCertificateRef leaf = NULL;
      SecIdentityCopyCertificate((__bridge SecIdentityRef)identity[@"identity"], &leaf);
      if (leaf != NULL) {
        client = [JFTlsStore infoForCertificate:leaf];
        CFRelease(leaf);
      }
    }
    return @{ @"ca": ca, @"client": client };
  }
}

- (NSArray<NSDictionary *> *)importCa:(NSData *)data endpoint:(NSString *)endpoint error:(NSError **)error
{
  NSArray *certificates = [JFTlsStore parseCertificates:data];
  if (certificates.count == 0) {
    if (error) *error = [NSError errorWithDomain:JFTlsErrorDomain code:1 userInfo:@{ NSLocalizedDescriptionKey: @"noCertificate" }];
    return nil;
  }
  @synchronized (self) {
    NSMutableDictionary *config = [[self storedConfig:endpoint] mutableCopy];
    NSMutableArray *ca = [config[@"ca"] ?: @[] mutableCopy];
    NSMutableArray *infos = [NSMutableArray new];
    for (id certificate in certificates) {
      NSString *fingerprint = [self addCertificate:(__bridge SecCertificateRef)certificate];
      if (![ca containsObject:fingerprint]) [ca addObject:fingerprint];
      [infos addObject:[JFTlsStore infoForCertificate:(__bridge SecCertificateRef)certificate]];
    }
    config[@"ca"] = ca;
    [self setStoredConfig:config endpoint:endpoint];
    return infos;
  }
}

- (void)removeCa:(NSString *)sha256 endpoint:(NSString *)endpoint
{
  @synchronized (self) {
    NSMutableDictionary *config = [[self storedConfig:endpoint] mutableCopy];
    NSMutableArray *ca = [config[@"ca"] ?: @[] mutableCopy];
    [ca removeObject:sha256];
    config[@"ca"] = ca;
    [self setStoredConfig:config endpoint:endpoint];
  }
}

#pragma mark - Client certificates

/// Returns @{ identity, leaf, chain (without the leaf) } or nil and an error.
+ (NSDictionary *)importPkcs12:(NSData *)data password:(NSString *)password error:(NSError **)error
{
  CFArrayRef items = NULL;
  OSStatus status = SecPKCS12Import((__bridge CFDataRef)data, (__bridge CFDictionaryRef)@{ (__bridge id)kSecImportExportPassphrase: password ?: @"" }, &items);
  NSArray *result = CFBridgingRelease(items);
  if (status != errSecSuccess) {
    // Files with AES encryption fail their integrity check (errSecPkcs12VerifyFailure) with a wrong password
    NSString *reason = status == errSecAuthFailed || status == errSecPkcs12VerifyFailure ? @"wrongPassword" : @"unrecognized";
    if (error) *error = [NSError errorWithDomain:JFTlsErrorDomain code:status userInfo:@{ NSLocalizedDescriptionKey: reason }];
    return nil;
  }
  for (NSDictionary *item in result) {
    id identity = item[(__bridge id)kSecImportItemIdentity];
    if (identity == nil) continue;
    SecCertificateRef leafRef = NULL;
    SecIdentityCopyCertificate((__bridge SecIdentityRef)identity, &leafRef);
    id leaf = CFBridgingRelease(leafRef);
    NSData *leafDer = leaf ? CFBridgingRelease(SecCertificateCopyData((__bridge SecCertificateRef)leaf)) : nil;
    NSMutableArray *chain = [NSMutableArray new];
    for (id certificate in item[(__bridge id)kSecImportItemCertChain] ?: @[]) {
      NSData *der = CFBridgingRelease(SecCertificateCopyData((__bridge SecCertificateRef)certificate));
      if (![der isEqualToData:leafDer]) [chain addObject:certificate];
    }
    return @{ @"identity": identity, @"leaf": leaf ?: [NSNull null], @"chain": chain };
  }
  if (error) *error = [NSError errorWithDomain:JFTlsErrorDomain code:2 userInfo:@{ NSLocalizedDescriptionKey: @"noPrivateKey" }];
  return nil;
}

- (NSDictionary *)keychainQuery:(NSString *)endpoint
{
  return @{
    (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecAttrService: JFTlsKeychainService,
    (__bridge id)kSecAttrAccount: endpoint,
  };
}

- (NSData *)keychainItem:(NSString *)endpoint
{
  NSMutableDictionary *query = [[self keychainQuery:endpoint] mutableCopy];
  query[(__bridge id)kSecReturnData] = @YES;
  query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
  CFTypeRef result = NULL;
  if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &result) != errSecSuccess) return nil;
  return CFBridgingRelease(result);
}

/// Replaces the item in place, a failed write keeps the previous client certificate.
- (OSStatus)setKeychainItem:(NSData *)value endpoint:(NSString *)endpoint
{
  NSDictionary *query = [self keychainQuery:endpoint];
  OSStatus status;
  if (value == nil) {
    status = SecItemDelete((__bridge CFDictionaryRef)query);
    if (status == errSecItemNotFound) status = errSecSuccess;
  } else {
    NSDictionary *attributes = @{
      (__bridge id)kSecValueData: value,
      (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    };
    status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)attributes);
    if (status == errSecItemNotFound) {
      NSMutableDictionary *item = [query mutableCopy];
      [item addEntriesFromDictionary:attributes];
      status = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
    }
  }
  if (status == errSecSuccess) {
    [self.identityCache removeObjectForKey:endpoint];
  } else {
    NSLog(@"[JFTls] Unable to store the client certificate of %@: %d", endpoint, (int)status);
  }
  return status;
}

- (NSDictionary *)identityForEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    if ([self storedConfig:endpoint][@"client"] == nil) return nil;
    NSDictionary *cached = self.identityCache[endpoint];
    if (cached != nil) return cached;
    NSData *item = [self keychainItem:endpoint];
    NSDictionary *json = item ? [NSJSONSerialization JSONObjectWithData:item options:0 error:nil] : nil;
    NSData *p12 = json[@"p12"] ? [[NSData alloc] initWithBase64EncodedString:json[@"p12"] options:0] : nil;
    if (p12 == nil) {
      [self logRepeated:[NSString stringWithFormat:@"Client certificate of %@ is no longer available", endpoint]];
      return nil;
    }
    NSError *error;
    NSDictionary *imported = [JFTlsStore importPkcs12:p12 password:json[@"password"] error:&error];
    if (imported == nil) {
      NSLog(@"[JFTls] Unable to load the client certificate of %@: %@", endpoint, error);
      return nil;
    }
    self.identityCache[endpoint] = imported;
    return imported;
  }
}

- (NSDictionary *)importClientCertificate:(NSData *)data password:(NSString *)password endpoint:(NSString *)endpoint error:(NSError **)error
{
  NSDictionary *imported = [JFTlsStore importPkcs12:data password:password error:error];
  if (imported == nil) return nil;

  NSData *item = [NSJSONSerialization dataWithJSONObject:@{ @"p12": [data base64EncodedStringWithOptions:0], @"password": password ?: @"" } options:0 error:nil];
  id leaf = imported[@"leaf"];
  NSDictionary *info = leaf != [NSNull null] ? [JFTlsStore infoForCertificate:(__bridge SecCertificateRef)leaf] : @{ @"subject": @"", @"sha256": @"" };
  @synchronized (self) {
    OSStatus status = [self setKeychainItem:item endpoint:endpoint];
    if (status != errSecSuccess) {
      if (error) *error = [NSError errorWithDomain:JFTlsErrorDomain code:status userInfo:@{ NSLocalizedDescriptionKey: @"keychain" }];
      return nil;
    }
    NSMutableDictionary *config = [[self storedConfig:endpoint] mutableCopy];
    config[@"client"] = info[@"subject"];
    [self setStoredConfig:config endpoint:endpoint];
    self.identityCache[endpoint] = imported;
  }

  NSMutableArray *contained = [NSMutableArray new];
  for (id certificate in imported[@"chain"]) {
    NSMutableDictionary *caInfo = [[JFTlsStore infoForCertificate:(__bridge SecCertificateRef)certificate] mutableCopy];
    NSData *der = CFBridgingRelease(SecCertificateCopyData((__bridge SecCertificateRef)certificate));
    caInfo[@"der"] = [der base64EncodedStringWithOptions:0];
    [contained addObject:caInfo];
  }
  return @{ @"client": info, @"contained": contained };
}

+ (NSString *)typeOfFile:(NSData *)data
{
  if ([self parseCertificates:data].count > 0) return @"certificate";
  // Without the password a PKCS#12 file fails the integrity check, other files fail to decode
  CFArrayRef items = NULL;
  OSStatus status = SecPKCS12Import((__bridge CFDataRef)data, (__bridge CFDictionaryRef)@{ (__bridge id)kSecImportExportPassphrase: @"" }, &items);
  if (items != NULL) CFRelease(items);
  return status == errSecSuccess || status == errSecAuthFailed || status == errSecPkcs12VerifyFailure ? @"pkcs12" : @"unknown";
}

- (void)removeClientCertificate:(NSString *)endpoint
{
  @synchronized (self) {
    [self setKeychainItem:nil endpoint:endpoint];
    NSMutableDictionary *config = [[self storedConfig:endpoint] mutableCopy];
    [config removeObjectForKey:@"client"];
    [self setStoredConfig:config endpoint:endpoint];
  }
}

#pragma mark - Snapshots

- (NSDictionary *)snapshot:(NSString *)endpoint
{
  @synchronized (self) {
    NSData *item = [self keychainItem:endpoint];
    return @{
      @"config": [self.defaults dictionaryForKey:endpoint] ?: [NSNull null],
      @"client": item ? [item base64EncodedStringWithOptions:0] : [NSNull null],
    };
  }
}

- (void)restore:(NSDictionary *)snapshot endpoint:(NSString *)endpoint
{
  @synchronized (self) {
    id client = snapshot[@"client"];
    NSData *item = [client isKindOfClass:NSString.class] ? [[NSData alloc] initWithBase64EncodedString:client options:0] : nil;
    [self setKeychainItem:item endpoint:endpoint];
    id config = snapshot[@"config"];
    [self setStoredConfig:[config isKindOfClass:NSDictionary.class] ? config : @{} endpoint:endpoint];
  }
}

- (void)clearEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    [self setKeychainItem:nil endpoint:endpoint];
    [self setStoredConfig:@{} endpoint:endpoint];
    [self.problems removeObjectForKey:endpoint];
  }
}

- (void)clearAll
{
  @synchronized (self) {
    for (NSString *endpoint in [self endpoints]) {
      [self setKeychainItem:nil endpoint:endpoint];
      [self.defaults removeObjectForKey:endpoint];
    }
    [self removeUnusedCertificates];
    [self.problems removeAllObjects];
  }
}

#pragma mark - Problems

- (void)logRepeated:(NSString *)message
{
  @synchronized (self) {
    if (self.logged == nil) self.logged = [NSMutableDictionary new];
    NSDate *last = self.logged[message];
    if (last != nil && -last.timeIntervalSinceNow < 60) return;
    if (self.logged.count > 100) [self.logged removeAllObjects];
    self.logged[message] = [NSDate date];
  }
  NSLog(@"[JFTls] %@", message);
}

- (void)reportProblem:(NSString *)type endpoint:(NSString *)endpoint detail:(NSString *)detail
{
  @synchronized (self) {
    self.problems[endpoint] = @{ @"type": type, @"detail": detail ?: @"", @"time": @([NSDate date].timeIntervalSince1970 * 1000) };
  }
}

- (void)reportFailure:(NSError *)error url:(NSURL *)url responded:(BOOL)responded
{
  if (error == nil || ![error.domain isEqualToString:NSURLErrorDomain]) return;
  // Errors of failed handshakes (-1200 to -1206)
  BOOL handshake = error.code <= NSURLErrorSecureConnectionFailed && error.code >= NSURLErrorClientCertificateRequired;
  // Servers can also close the connection (-1005) or cancel the authentication (-1012) after rejecting a
  // certificate, but networks drop connections too
  BOOL closed = error.code == NSURLErrorNetworkConnectionLost || error.code == NSURLErrorUserCancelledAuthentication;
  NSString *endpoint = [JFTlsStore endpointForURL:url];
  if (!(handshake || (closed && !responded)) || endpoint == nil) return;
  @synchronized (self) {
    NSDictionary *problem = self.problems[endpoint];
    NSString *type = problem[@"type"];
    double age = [NSDate date].timeIntervalSince1970 - [problem[@"time"] doubleValue] / 1000;
    if (closed && age > JFTlsRejectionDelay) return;
    if ([type isEqualToString:JFTlsProblemClientCertificateSent] || [type isEqualToString:JFTlsProblemClientCertificateExpired]) {
      NSMutableDictionary *rejected = [problem mutableCopy];
      rejected[@"rejected"] = @YES;
      self.problems[endpoint] = rejected;
      NSLog(@"[JFTls] Client certificate rejected by %@ (%ld)", endpoint, (long)error.code);
    }
  }
}

- (NSDictionary *)lastProblemForEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    return self.problems[endpoint];
  }
}

- (void)clearProblemForEndpoint:(NSString *)endpoint
{
  @synchronized (self) {
    [self.problems removeObjectForKey:endpoint];
  }
}

#pragma mark - Challenges

/// Reads one DER element at *cursor. Returns NO for malformed input.
static BOOL JFDerRead(const uint8_t **cursor, const uint8_t *end, uint8_t *tag, const uint8_t **content, size_t *length)
{
  const uint8_t *p = *cursor;
  if (end - p < 2) return NO;
  *tag = *p++;
  size_t len = *p++;
  if (len & 0x80) {
    int bytes = len & 0x7f;
    if (bytes == 0 || bytes > 4 || end - p < bytes) return NO;
    len = 0;
    while (bytes--) len = (len << 8) | *p++;
  }
  if ((size_t)(end - p) < len) return NO;
  *content = p;
  *length = len;
  *cursor = p + len;
  return YES;
}

/// Finds the issuer and validity of a certificate: tbsCertificate SEQUENCE { [0] version OPTIONAL, serial, signature,
/// issuer, validity, ... }. Returns NO for malformed input.
static BOOL JFDerTbsFields(NSData *der, const uint8_t **issuer, size_t *issuerLength, const uint8_t **validity, size_t *validityLength)
{
  const uint8_t *p = der.bytes, *end = p + der.length, *content;
  size_t length;
  uint8_t tag;
  if (!JFDerRead(&p, end, &tag, &content, &length) || tag != 0x30) return NO;
  p = content; end = content + length;
  if (!JFDerRead(&p, end, &tag, &content, &length) || tag != 0x30) return NO;
  p = content; end = content + length;
  if (!JFDerRead(&p, end, &tag, &content, &length)) return NO;
  if (tag == 0xA0 && !JFDerRead(&p, end, &tag, &content, &length)) return NO; // serial
  if (!JFDerRead(&p, end, &tag, &content, &length)) return NO; // signature algorithm
  if (!JFDerRead(&p, end, &tag, issuer, issuerLength) || tag != 0x30) return NO;
  if (!JFDerRead(&p, end, &tag, validity, validityLength) || tag != 0x30) return NO;
  return YES;
}

/// The common name (or else the organization) of the issuer of a certificate, iOS has no public API for it.
+ (NSString *)issuerNameOfCertificate:(SecCertificateRef)certificate
{
  NSData *der = CFBridgingRelease(SecCertificateCopyData(certificate));
  const uint8_t *p, *end, *validity;
  size_t length, validityLength;
  uint8_t tag;
  if (!JFDerTbsFields(der, &p, &length, &validity, &validityLength)) return nil;
  end = p + length;

  NSString *commonName = nil, *organization = nil;
  // Name ::= SEQUENCE OF SET OF SEQUENCE { type OID, value }
  while (p < end) {
    const uint8_t *set; size_t setLength;
    if (!JFDerRead(&p, end, &tag, &set, &setLength) || tag != 0x31) break;
    const uint8_t *q = set, *setEnd = set + setLength;
    while (q < setEnd) {
      const uint8_t *pair; size_t pairLength;
      if (!JFDerRead(&q, setEnd, &tag, &pair, &pairLength) || tag != 0x30) break;
      const uint8_t *r = pair, *pairEnd = pair + pairLength, *oid, *value;
      size_t oidLength, valueLength;
      uint8_t valueTag;
      if (!JFDerRead(&r, pairEnd, &tag, &oid, &oidLength) || tag != 0x06) continue;
      if (!JFDerRead(&r, pairEnd, &valueTag, &value, &valueLength)) continue;
      if (oidLength != 3 || oid[0] != 0x55 || oid[1] != 0x04) continue;
      NSStringEncoding encoding = valueTag == 0x0C ? NSUTF8StringEncoding : NSISOLatin1StringEncoding;
      NSString *text = [[NSString alloc] initWithBytes:value length:valueLength encoding:encoding];
      if (oid[2] == 0x03 && commonName == nil) commonName = text;
      if (oid[2] == 0x0A && organization == nil) organization = text;
    }
  }
  return commonName ?: organization;
}

/// notBefore and notAfter of a certificate, iOS only has an API for them since iOS 18.
+ (NSArray<NSDate *> *)validityOfCertificate:(SecCertificateRef)certificate
{
  NSData *der = CFBridgingRelease(SecCertificateCopyData(certificate));
  const uint8_t *issuer, *p;
  size_t issuerLength, length;
  if (!JFDerTbsFields(der, &issuer, &issuerLength, &p, &length)) return nil;
  const uint8_t *end = p + length;
  NSMutableArray *dates = [NSMutableArray new];
  for (int i = 0; i < 2; i++) {
    const uint8_t *value; size_t valueLength; uint8_t tag;
    if (!JFDerRead(&p, end, &tag, &value, &valueLength)) return nil;
    NSString *text = [[NSString alloc] initWithBytes:value length:valueLength encoding:NSASCIIStringEncoding];
    NSDateFormatter *formatter = [NSDateFormatter new];
    formatter.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    formatter.timeZone = [NSTimeZone timeZoneWithAbbreviation:@"UTC"];
    // UTCTime: YYMMDDHHMMSSZ, GeneralizedTime: YYYYMMDDHHMMSSZ
    formatter.dateFormat = tag == 0x17 ? @"yyMMddHHmmss'Z'" : @"yyyyMMddHHmmss'Z'";
    if (tag == 0x17) {
      // UTCTime years 50-99 are 1950-1999
      formatter.twoDigitStartDate = [NSDate dateWithTimeIntervalSince1970:-631152000];
    }
    NSDate *date = text ? [formatter dateFromString:text] : nil;
    if (date == nil) return nil;
    [dates addObject:date];
  }
  return dates;
}

+ (NSString *)iso8601:(NSDate *)date
{
  return date ? [[NSISO8601DateFormatter new] stringFromDate:date] : nil;
}

/// The problem of a server certificate that iOS refused, with its detail.
+ (NSArray<NSString *> *)problemOfTrust:(SecTrustRef)trust error:(NSError *)error
{
  NSInteger code = error.code;
  SecCertificateRef leaf = SecTrustGetCertificateCount(trust) > 0 ? SecTrustGetCertificateAtIndex(trust, 0) : NULL;
  if (code == errSecCertificateExpired || code == errSecCertificateNotValidYet) {
    // The first certificate of the chain that is not valid now
    NSDate *now = [NSDate date];
    for (CFIndex i = 0; i < SecTrustGetCertificateCount(trust); i++) {
      NSArray<NSDate *> *validity = [self validityOfCertificate:SecTrustGetCertificateAtIndex(trust, i)];
      if (validity.count != 2) continue;
      if ([validity[1] compare:now] == NSOrderedAscending) return @[ JFTlsProblemExpired, [self iso8601:validity[1]] ];
      if ([validity[0] compare:now] == NSOrderedDescending) return @[ JFTlsProblemNotYetValid, [self iso8601:validity[0]] ];
    }
    return @[ code == errSecCertificateExpired ? JFTlsProblemExpired : JFTlsProblemNotYetValid, @"" ];
  }
  if (code == errSecHostNameMismatch) {
    return @[ JFTlsProblemHostnameMismatch, @"" ];
  }
  if (code == errSecNotTrusted || code == errSecCreateChainFailed || code == errSecMissingRequiredExtension || code == 0) {
    return @[ JFTlsProblemUntrusted, (leaf ? [self issuerNameOfCertificate:leaf] : nil) ?: @"" ];
  }
  // Refused by the policy of iOS: validity too long, extended key usage, weak keys or signatures
  return @[ JFTlsProblemRejectedByIos, error.localizedDescription ?: @"" ];
}

- (BOOL)handleChallenge:(NSURLAuthenticationChallenge *)challenge completion:(JFTlsChallengeCompletion)completion
{
  NSURLProtectionSpace *space = challenge.protectionSpace;
  NSString *method = space.authenticationMethod;
  BOOL isTrust = [method isEqualToString:NSURLAuthenticationMethodServerTrust];
  BOOL isClient = [method isEqualToString:NSURLAuthenticationMethodClientCertificate];
  if (!isTrust && !isClient) return NO;

  NSString *endpoint = [JFTlsStore endpointForHost:space.host port:space.port];
  if (endpoint == nil) {
    completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    return YES;
  }

  if (isTrust) {
    SecTrustRef trust = space.serverTrust;
    if (trust == NULL) {
      completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
      return YES;
    }
    NSArray *ca = [self caCertificatesForEndpoint:endpoint];
    if (ca.count > 0) {
      // Imported CAs in addition to the system ones, hostname and expiry are still checked
      SecTrustSetAnchorCertificates(trust, (__bridge CFArrayRef)ca);
      SecTrustSetAnchorCertificatesOnly(trust, false);
    }
    CFErrorRef errorRef = NULL;
    BOOL trusted = SecTrustEvaluateWithError(trust, &errorRef);
    NSError *error = CFBridgingRelease(errorRef);
    if (trusted) {
      if (ca.count > 0) {
        completion(NSURLSessionAuthChallengeUseCredential, [NSURLCredential credentialForTrust:trust]);
      } else {
        completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
      }
    } else {
      NSArray<NSString *> *problem = [JFTlsStore problemOfTrust:trust error:error];
      [self logRepeated:[NSString stringWithFormat:@"Server certificate of %@ not trusted (%@, %ld): %@", endpoint, problem[0], (long)error.code, error.localizedDescription]];
      [self reportProblem:problem[0] endpoint:endpoint detail:problem[1]];
      completion(ca.count > 0 ? NSURLSessionAuthChallengeCancelAuthenticationChallenge : NSURLSessionAuthChallengePerformDefaultHandling, nil);
    }
    return YES;
  }

  NSDictionary *identity = [self identityForEndpoint:endpoint];
  if (identity == nil) {
    BOOL configured;
    @synchronized (self) {
      configured = [self storedConfig:endpoint][@"client"] != nil;
    }
    [self logRepeated:[NSString stringWithFormat:@"Client certificate requested by %@, %@", endpoint, configured ? @"unavailable" : @"none configured"]];
    [self reportProblem:configured ? JFTlsProblemClientCertificateUnavailable : JFTlsProblemClientCertificateRequired endpoint:endpoint detail:nil];
    completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    return YES;
  }
  // Sent anyway, the server decides
  id leaf = identity[@"leaf"];
  NSArray<NSDate *> *validity = leaf != [NSNull null] ? [JFTlsStore validityOfCertificate:(__bridge SecCertificateRef)leaf] : nil;
  if (validity.count == 2 && [validity[1] compare:[NSDate date]] == NSOrderedAscending) {
    [self logRepeated:[NSString stringWithFormat:@"Client certificate of %@ expired on %@", endpoint, [JFTlsStore iso8601:validity[1]]]];
    [self reportProblem:JFTlsProblemClientCertificateExpired endpoint:endpoint detail:[JFTlsStore iso8601:validity[1]]];
  } else {
    [self reportProblem:JFTlsProblemClientCertificateSent endpoint:endpoint detail:nil];
  }
#if DEBUG
  NSLog(@"[JFTls] Client certificate sent to %@", endpoint);
#endif
  // CFNetwork crashes on an empty array, a PKCS#12 file often contains no CA certificate
  NSArray *chain = [identity[@"chain"] count] > 0 ? identity[@"chain"] : nil;
  NSURLCredential *credential = [NSURLCredential credentialWithIdentity:(__bridge SecIdentityRef)identity[@"identity"]
                                                           certificates:chain
                                                            persistence:NSURLCredentialPersistenceNone];
  completion(NSURLSessionAuthChallengeUseCredential, credential);
  return YES;
}

#pragma mark - Connections

- (void)renewConnections
{
  @synchronized (self) {
    self.connectionGeneration += 1;
  }
}

@end
