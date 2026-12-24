#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>

NS_ASSUME_NONNULL_BEGIN
// One bounded, synchronous encoder shared by the simulator display and iPhone runner.
@interface RKEncoder : NSObject
- (nullable instancetype)initWithWidth:(int)width
                                height:(int)height
                                  hevc:(BOOL)hevc
                                   fps:(int)fps
                               bitrate:(int)bitrate;
- (nullable NSData *)encodeBuffer:(CVPixelBufferRef)buffer time:(uint64_t)micros key:(BOOL)key;
- (nullable NSData *)encodeImage:(CGImageRef)image;
@end
NS_ASSUME_NONNULL_END
