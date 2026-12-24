// macOS helper for one explicitly selected CoreSimulator display.
// Xcode's private interfaces are limited to primaryDisplay and framebufferSurface.
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <IOSurface/IOSurfaceObjC.h>
#import "Encoder.h"
#import <dlfcn.h>
#import <time.h>

@interface NSObject (SimulatorDisplay)
+ (id)sharedServiceContextForDeveloperDir:(NSString *)directory error:(NSError **)error;
- (id)defaultDeviceSetWithError:(NSError **)error;
- (NSDictionary *)devicesByUDID;
- (id)io;
- (NSArray *)ioPorts;
- (id)descriptor;
- (id)screenProperties;
- (NSString *)deviceName;
- (IOSurface *)framebufferSurface;
@end

static id primaryDisplay(NSString *developer, NSUUID *udid) {
  if (!udid || !dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
                       RTLD_NOW | RTLD_LOCAL))
    return nil;
  Class service = NSClassFromString(@"SimServiceContext");
  if (![service respondsToSelector:@selector(sharedServiceContextForDeveloperDir:error:)])
    return nil;
  id context = [service sharedServiceContextForDeveloperDir:developer error:NULL];
  if (![context respondsToSelector:@selector(defaultDeviceSetWithError:)]) return nil;
  id set = [context defaultDeviceSetWithError:NULL];
  if (![set respondsToSelector:@selector(devicesByUDID)]) return nil;
  id device = [set devicesByUDID][udid];
  if (![device respondsToSelector:@selector(io)]) return nil;
  id io = [device io];
  if (![io respondsToSelector:@selector(ioPorts)]) return nil;
  for (id port in [io ioPorts]) {
    if (![port respondsToSelector:@selector(descriptor)]) continue;
    id display = [port descriptor];
    if (![display respondsToSelector:@selector(framebufferSurface)] ||
        ![display respondsToSelector:@selector(screenProperties)])
      continue;
    id properties = [display screenProperties];
    if ([properties respondsToSelector:@selector(deviceName)] &&
        [[properties deviceName] isEqual:@"primary"])
      return display;
  }
  return nil;
}

static void check(OSStatus status) {
  if (status != noErr) {
    fprintf(stderr, "VideoToolbox error %d\n", (int)status);
    exit(2);
  }
}

static void sendBytes(const void *bytes, size_t size) {
  if (fwrite(bytes, 1, size, stdout) != size) exit(3);
}

static int stream(id display, BOOL hevc, int fps, int bitrate, BOOL probe) {
  IOSurface *initial = [display framebufferSurface];
  if (!initial || !initial.width || !initial.height) return 1;
  int width = (int)initial.width, height = (int)initial.height;
  RKEncoder *encoder = [[RKEncoder alloc] initWithWidth:width height:height hevc:hevc fps:fps bitrate:bitrate];
  if (!encoder) return 2;
  if (probe) return 0;
  uint32_t size[] = {htonl(width), htonl(height)};
  sendBytes(size, sizeof(size));
  fflush(stdout);
  uint64_t lastKey = 0;
  IOSurfaceID lastSurface = 0;
  uint32_t lastSeed = 0;
  // Complete one frame before reading the next. A slow pipe cannot queue raw images.
  while (true) {
    @autoreleasepool {
      uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000;
      IOSurface *surface = [display framebufferSurface];
      if (!surface) return 1;
      if ((int)surface.width != width || (int)surface.height != height) return 5;
      IOSurfaceRef ref = (__bridge IOSurfaceRef)surface;
      uint32_t seed = IOSurfaceGetSeed(ref);
      IOSurfaceID identifier = IOSurfaceGetID(ref);
      BOOL key = !lastKey || now - lastKey >= 1000000;
      if (key || identifier != lastSurface || seed != lastSeed) {
        CVPixelBufferRef buffer;
        check(CVPixelBufferCreateWithIOSurface(NULL, ref, NULL, &buffer));
        NSData *packet = [encoder encodeBuffer:buffer time:now key:key];
        CVPixelBufferRelease(buffer);
        if (!packet) return 4;
        sendBytes(packet.bytes, packet.length);
        if (fflush(stdout)) return 3;
        if (key) lastKey = now;
        lastSeed = seed;
        lastSurface = identifier;
      }
      uint64_t elapsed = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000 - now;
      if (elapsed < 1000000ULL / fps) usleep((useconds_t)(1000000 / fps - elapsed));
    }
  }
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 7) return 1;
    int fps = atoi(argv[4]), bitrate = atoi(argv[5]);
    if (fps <= 0 || fps > 60 || bitrate <= 0) return 1;
    @try {
      id display = primaryDisplay(@(argv[1]), [[NSUUID alloc] initWithUUIDString:@(argv[2])]);
      return stream(display, !strcmp(argv[3], "hvc1"), fps, bitrate, !strcmp(argv[6], "probe"));
    } @catch (NSException *exception) {
      fprintf(stderr, "Incompatible CoreSimulator display API\n");
      return 1;
    }
  }
}
