//go:build darwin && cgo

#import "window.h"
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <math.h>
#include <string.h>
#include <unistd.h>

static void VSCopyWindowString(NSString *value, char *output, size_t capacity) {
  if (!value.length || !capacity)
    return;
  NSUInteger written = 0;
  [value getBytes:output
        maxLength:capacity - 1
       usedLength:&written
         encoding:NSUTF8StringEncoding
          options:0
            range:NSMakeRange(0, value.length)
   remainingRange:NULL];
  output[written] = '\0';
}

static NSDictionary<NSNumber *, NSNumber *> *VSShareableOwners(void) {
  NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID));
  NSMutableDictionary *owners = [NSMutableDictionary dictionary];
  for (NSDictionary *entry in info) {
    NSNumber *window = entry[(__bridge NSString *)kCGWindowNumber];
    NSNumber *owner = entry[(__bridge NSString *)kCGWindowOwnerPID];
    NSNumber *sharing = entry[(__bridge NSString *)kCGWindowSharingState];
    if (window && owner && sharing.unsignedIntValue != kCGWindowSharingNone)
      owners[window] = owner;
  }
  return owners;
}

static BOOL VSWindowIsEligible(SCWindow *window) {
  if (!window || window.windowID == 0 || window.windowLayer != 0 ||
      !window.onScreen || window.frame.size.width < 64 ||
      window.frame.size.height < 64)
    return NO;
  SCRunningApplication *application = window.owningApplication;
  if (!application || application.processID <= 0 ||
      (uint32_t)application.processID == (uint32_t)getpid())
    return NO;
  NSString *bundle = application.bundleIdentifier;
  if ([bundle isEqualToString:@"com.apple.dock"] ||
      [bundle isEqualToString:@"com.apple.WindowServer"] ||
      [bundle isEqualToString:@"com.apple.controlcenter"] ||
      [bundle isEqualToString:@"com.apple.systemuiserver"])
    return NO;
  NSRunningApplication *running =
      [NSRunningApplication runningApplicationWithProcessIdentifier:
                                application.processID];
  return running && !running.hidden &&
         running.activationPolicy == NSApplicationActivationPolicyRegular;
}

SCWindow *vs_find_window(SCShareableContent *content, uint32_t window_id,
                         uint32_t process_id) {
  if ([VSShareableOwners()[@(window_id)] unsignedIntValue] != process_id)
    return nil;
  for (SCWindow *window in content.windows)
    if (window.windowID == window_id &&
        window.owningApplication.processID == (pid_t)process_id &&
        VSWindowIsEligible(window))
      return window;
  return nil;
}

SCDisplay *vs_window_display(SCWindow *window,
                             NSArray<SCDisplay *> *displays) {
  SCDisplay *best = nil;
  CGFloat bestArea = 0;
  for (SCDisplay *display in displays) {
    if (display.displayID == 0 || display.frame.size.width <= 0 ||
        display.frame.size.height <= 0)
      continue;
    CGRect intersection = CGRectIntersection(window.frame, display.frame);
    if (CGRectIsNull(intersection) || CGRectIsInfinite(intersection))
      continue;
    CGFloat area = intersection.size.width * intersection.size.height;
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best;
}

static int VSReadWindow(SCWindow *window, NSArray<SCDisplay *> *displays,
                        VSShareableWindow *out) {
  if (!VSWindowIsEligible(window))
    return 1;
  SCDisplay *display = vs_window_display(window, displays);
  if (!display)
    return 1;
  double scale = CGDisplayPixelsWide(display.displayID) / display.frame.size.width;
  if (!(scale > 0) || scale > 16 || !isfinite(scale))
    return 1;
  memset(out, 0, sizeof(*out));
  out->id = window.windowID;
  out->process_id = (uint32_t)window.owningApplication.processID;
  out->display_id = display.displayID;
  out->x = (int32_t)window.frame.origin.x;
  out->y = (int32_t)window.frame.origin.y;
  out->logical_width = window.frame.size.width;
  out->logical_height = window.frame.size.height;
  out->scale = scale;
  out->on_screen = 1;
  out->regular_application = 1;
  out->shareable = 1;
  VSCopyWindowString(window.title, out->title, sizeof(out->title));
  VSCopyWindowString(window.owningApplication.applicationName,
                     out->application_name, sizeof(out->application_name));
  VSCopyWindowString(window.owningApplication.bundleIdentifier,
                     out->bundle_identifier, sizeof(out->bundle_identifier));
  return 0;
}

int vs_list_windows(VSShareableWindow *out, uint32_t capacity,
                    uint32_t *count) {
  if (!CGPreflightScreenCaptureAccess())
    return 2;
  @autoreleasepool {
    if (@available(macOS 12.3, *)) {
      dispatch_semaphore_t ready = dispatch_semaphore_create(0);
      __block SCShareableContent *content = nil;
      __block BOOL failed = NO;
      [SCShareableContent
          getShareableContentExcludingDesktopWindows:YES
                                 onScreenWindowsOnly:YES
                                   completionHandler:^(
                                       SCShareableContent *result,
                                       NSError *error) {
                                     content = result;
                                     failed = error != nil;
                                     dispatch_semaphore_signal(ready);
                                   }];
      if (dispatch_semaphore_wait(
              ready, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0)
        return 5;
      if (failed || !content)
        return 7;
      NSDictionary *owners = VSShareableOwners();
      *count = 0;
      for (SCWindow *window in content.windows) {
        if (*count >= capacity)
          break;
        if ([owners[@(window.windowID)] intValue] != window.owningApplication.processID)
          continue;
        VSShareableWindow candidate;
        if (VSReadWindow(window, content.displays, &candidate) == 0)
          out[(*count)++] = candidate;
      }
      return 0;
    }
    return 1;
  }
}
