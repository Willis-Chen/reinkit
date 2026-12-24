#import "Encoder.h"
#import <time.h>

// VideoToolbox produces length-prefixed NAL units. Repeat the codec configuration
// at each sync point so a subscriber can start decoding at any keyframe.
static NSData *packetForSample(CMSampleBufferRef sample, BOOL hevc) {
  NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
  BOOL key =
      ![attachments.firstObject[(__bridge NSString *)kCMSampleAttachmentKey_NotSync] boolValue];
  uint32_t start = htonl(1);
  NSMutableData *packet = [NSMutableData data];
  if (key) {
    CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sample);
    size_t count = 1;
    int prefix = 0;
    for (size_t i = 0; i < count; ++i) {
      const uint8_t *bytes;
      size_t size;
      OSStatus result = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                                   format, i, &bytes, &size, &count, &prefix)
                             : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                                   format, i, &bytes, &size, &count, &prefix);
      if (result != noErr || prefix != 4) return nil;
      [packet appendBytes:&start length:4];
      [packet appendBytes:bytes length:size];
    }
  }
  CMBlockBufferRef data = CMSampleBufferGetDataBuffer(sample);
  size_t remaining = CMBlockBufferGetDataLength(data);
  size_t pos = packet.length;
  [packet increaseLengthBy:remaining];
  uint8_t *next = (uint8_t *)packet.mutableBytes + pos;
  if (CMBlockBufferCopyDataBytes(data, 0, remaining, next) != noErr) return nil;
  while (remaining) {
    if (remaining < 4) return nil;
    uint32_t encoded;
    memcpy(&encoded, next, sizeof(encoded));
    uint32_t n = CFSwapInt32BigToHost(encoded);
    if (!n || n > remaining - 4) return nil;
    memcpy(next, &start, 4);
    remaining -= 4 + n;
    next += 4 + n;
  }
  if (!packet.length || packet.length > 8 * 1024 * 1024) return nil;
  uint32_t length = htonl((uint32_t)packet.length | (key ? 0x80000000 : 0));
  CMTime time = CMTimeConvertScale(CMSampleBufferGetPresentationTimeStamp(sample), 1000000,
                                   kCMTimeRoundingMethod_Default);
  uint64_t pts = CFSwapInt64HostToBig(time.value);
  NSMutableData *result = [NSMutableData dataWithBytes:&length length:4];
  [result appendBytes:&pts length:8];
  [result appendData:packet];
  return result;
}

@implementation RKEncoder {
  VTCompressionSessionRef _encoder;
  BOOL _hevc;
  int _fps;
  uint64_t _lastKey;
}

- (instancetype)initWithWidth:(int)width
                       height:(int)height
                         hevc:(BOOL)hevc
                          fps:(int)fps
                      bitrate:(int)bitrate {
  if (!(self = [super init])) return nil;
  _hevc = hevc;
  _fps = fps;
  if (VTCompressionSessionCreate(NULL, width, height,
                                 hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264, NULL, NULL,
                                 NULL, NULL, NULL, &_encoder) != noErr)
    return nil;
  NSDictionary *settings = @{
    (__bridge NSString *)kVTCompressionPropertyKey_RealTime : @YES,
    (__bridge NSString *)kVTCompressionPropertyKey_AllowFrameReordering : @NO,
    (__bridge NSString *)kVTCompressionPropertyKey_AverageBitRate : @(bitrate),
    (__bridge NSString *)kVTCompressionPropertyKey_ExpectedFrameRate : @(fps),
  };
  if (VTSessionSetProperties(_encoder, (__bridge CFDictionaryRef)settings) != noErr ||
      VTCompressionSessionPrepareToEncodeFrames(_encoder) != noErr)
    return nil;
  return self;
}

- (void)dealloc {
  if (_encoder) {
    VTCompressionSessionInvalidate(_encoder);
    CFRelease(_encoder);
  }
}

- (NSData *)encodeBuffer:(CVPixelBufferRef)buffer time:(uint64_t)micros key:(BOOL)key {
  NSDictionary *options =
      key ? @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES} : nil;
  __block NSData *result = nil;
  BOOL hevc = _hevc;
  OSStatus encoded = VTCompressionSessionEncodeFrameWithOutputHandler(
      _encoder, buffer, CMTimeMake(micros, 1000000), CMTimeMake(1, _fps),
      (__bridge CFDictionaryRef)options, NULL,
      ^(OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
        if (status == noErr && sample && !(flags & kVTEncodeInfo_FrameDropped))
          result = packetForSample(sample, hevc);
      });
  if (encoded != noErr || VTCompressionSessionCompleteFrames(_encoder, kCMTimeInvalid) != noErr)
    return nil;
  return result;
}

- (NSData *)encodeImage:(CGImageRef)image {
  size_t w = CGImageGetWidth(image), h = CGImageGetHeight(image);
  CVPixelBufferRef pixels;
  NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey : @{}};
  if (CVPixelBufferCreate(NULL, w, h, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)attrs,
                          &pixels) != noErr)
    return nil;
  if (CVPixelBufferLockBaseAddress(pixels, 0) != noErr) {
    CVPixelBufferRelease(pixels);
    return nil;
  }
  CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
  CGContextRef ctx = CGBitmapContextCreate(CVPixelBufferGetBaseAddress(pixels), w, h, 8,
                                           CVPixelBufferGetBytesPerRow(pixels), space,
                                           kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst);
  CGColorSpaceRelease(space);
  if (ctx) {
    CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), image);
    CGContextRelease(ctx);
  }
  CVPixelBufferUnlockBaseAddress(pixels, 0);
  uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000;
  BOOL key = !_lastKey || now - _lastKey >= 1000000;
  NSData *data = ctx ? [self encodeBuffer:pixels time:now key:key] : nil;
  CVPixelBufferRelease(pixels);
  if (data && key) _lastKey = now;
  return data;
}
@end
