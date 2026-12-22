#import <Foundation/Foundation.h>
#import <VisionCamera/FrameProcessorPlugin.h>
#import <VisionCamera/FrameProcessorPluginRegistry.h>

// Forward-declare Swift plugin class so Obj-C registration compiles regardless
// of the generated Swift module header name.
@interface ManadrainOcrFrameProcessorPlugin : FrameProcessorPlugin
@end

VISION_EXPORT_SWIFT_FRAME_PROCESSOR(ManadrainOcrFrameProcessorPlugin, scanCardRois)
