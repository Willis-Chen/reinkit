#import "Encoder.h"
#import <XCUIAutomation/XCUIAutomation.h>

// Xcode's extended snapshot selector lets the observer retain the non-modal
// branch as well. Check availability before use on each Xcode release.
@interface XCUIElement (ReinKitSnapshot)
- (id<XCUIElementSnapshot> _Nullable)snapshotWithParameters:(NSDictionary* _Nonnull)parameters
                                                      error:(NSError* _Nullable* _Nullable)error
    NS_SWIFT_NAME(snapshot(parameters:));
@end
