#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(ManadrainCatalogIo, NSObject)

RCT_EXTERN_METHOD(verifyAndGunzip:(NSString *)sourceGzPath
                  destDbPath:(NSString *)destDbPath
                  expectedGzSha256:(NSString *)expectedGzSha256
                  expectedUncompressedSha256:(NSString * _Nullable)expectedUncompressedSha256
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(loadArtHashIndex:(NSString *)catalogPath
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
