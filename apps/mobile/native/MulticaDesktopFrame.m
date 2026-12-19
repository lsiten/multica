#import <react-native-webrtc/WebRTCModule.h>
#import <react-native-webrtc/I420Converter.h>
#import <CoreImage/CoreImage.h>

// Subscribe only to the current remote track. A screenshot of the app would include private overlays.
@interface MulticaDesktopFrame : NSObject <RTCVideoRenderer>
@property(nonatomic, strong) RTCVideoTrack *track;
@property(nonatomic, copy) RCTPromiseResolveBlock resolve;
@property(nonatomic, copy) RCTPromiseRejectBlock reject;
@property(nonatomic) BOOL finished;
@end

@implementation MulticaDesktopFrame
- (void)setSize:(CGSize)size {}

- (void)renderFrame:(RTCVideoFrame *)frame {
  if (frame && (frame.width <= 2 || frame.height <= 2)) return;
  @synchronized (self) {
    if (self.finished) return;
    self.finished = YES;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.track removeRenderer:self];
    self.track = nil;
  });
  if (!frame) {
    self.reject(@"frame_timeout", @"No current video frame", nil);
    return;
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @autoreleasepool {
      CVPixelBufferRef pixels = NULL;
      if ([frame.buffer isKindOfClass:[RTCCVPixelBuffer class]]) {
        pixels = CVPixelBufferRetain(((RTCCVPixelBuffer *)frame.buffer).pixelBuffer);
      } else {
        I420Converter *converter = [I420Converter new];
        if ([converter prepareForAccelerateConversion] == kvImageNoError) {
          pixels = [converter convertI420ToPixelBuffer:(RTCI420Buffer *)[frame.buffer toI420]];
        }
      }
      if (!pixels) {
        self.reject(@"frame_conversion", @"Cannot read this video format", nil);
        return;
      }
      CIImage *image = [CIImage imageWithCVPixelBuffer:pixels];
      CVPixelBufferRelease(pixels);
      int orientation = frame.rotation == RTCVideoRotation_90 ? 6 :
        frame.rotation == RTCVideoRotation_180 ? 3 : frame.rotation == RTCVideoRotation_270 ? 8 : 1;
      image = [image imageByApplyingOrientation:orientation];
      CGImageRef cg = [[CIContext context] createCGImage:image fromRect:image.extent];
      NSData *data = cg ? UIImageJPEGRepresentation([UIImage imageWithCGImage:cg], 0.94) : nil;
      if (cg) CGImageRelease(cg);
      if (data) self.resolve([data base64EncodedStringWithOptions:0]);
      else self.reject(@"frame_encoding", @"Cannot encode video frame", nil);
    }
  });
}
@end

@implementation WebRTCModule (MulticaDesktopFrame)
RCT_EXPORT_METHOD(multicaDesktopFrame:(NSString *)streamId
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  dispatch_async(self.workerQueue, ^{
    RTCVideoTrack *track = [self streamForReactTag:streamId].videoTracks.firstObject;
    if (!track) {
      reject(@"frame_unavailable", @"Remote track unavailable", nil);
      return;
    }
    MulticaDesktopFrame *capture = [MulticaDesktopFrame new];
    capture.track = track;
    capture.resolve = resolve;
    capture.reject = reject;
    dispatch_async(dispatch_get_main_queue(), ^{
      [track addRenderer:capture];
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [capture renderFrame:nil];
      });
    });
  });
}

RCT_EXPORT_METHOD(multicaDesktopCrop:(NSString *)jpeg x:(double)x y:(double)y
                  width:(double)width height:(double)height
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    NSData *data = [[NSData alloc] initWithBase64EncodedString:jpeg options:0];
    UIImage *image = [UIImage imageWithData:data];
    CGSize size = image.size;
    CGRect bounds = CGRectMake(0, 0, size.width, size.height);
    CGRect region = CGRectIntegral(CGRectMake(x*size.width, y*size.height, width*size.width, height*size.height));
    if (!image.CGImage || CGRectIsEmpty(region) || !CGRectContainsRect(bounds, region)) {
      reject(@"crop_invalid", @"Invalid selection", nil);
      return;
    }
    CGImageRef cropped = CGImageCreateWithImageInRect(image.CGImage, region);
    NSData *result = cropped ? UIImageJPEGRepresentation([UIImage imageWithCGImage:cropped], 0.94) : nil;
    if (cropped) CGImageRelease(cropped);
    if (result) resolve([result base64EncodedStringWithOptions:0]);
    else reject(@"crop_failed", @"Cannot crop video frame", nil);
  });
}
@end

#import <React/RCTViewManager.h>

// UIKeyInput exposes committed text separately from the marked range used
// by Chinese and Japanese keyboards. Keep composition on the device.
@interface MulticaLiveField : UITextField <UITextFieldDelegate>
@property(nonatomic,copy) RCTDirectEventBlock onCommit;
@end

@implementation MulticaLiveField
- (instancetype)initWithFrame:(CGRect)frame {
  if ((self = [super initWithFrame:frame])) {
    self.delegate = self;
    self.autocorrectionType = UITextAutocorrectionTypeNo;
    self.autocapitalizationType = UITextAutocapitalizationTypeNone;
    self.smartQuotesType = UITextSmartQuotesTypeNo;
    self.smartDashesType = UITextSmartDashesTypeNo;
    self.textColor = UIColor.clearColor;
    self.tintColor = UIColor.clearColor;
    self.accessibilityElementsHidden = YES;
    self.isAccessibilityElement = NO;
    self.font = [UIFont systemFontOfSize:16];
    [self addTarget:self action:@selector(commitIfReady) forControlEvents:UIControlEventEditingChanged];
  }
  return self;
}
- (void)didMoveToWindow {
  [super didMoveToWindow];
  if (!self.window) {
    self.text = @"";
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    if (self.window) [self becomeFirstResponder];
  });
}
- (void)commitIfReady {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!self.window || !self.isFirstResponder || self.markedTextRange || !self.onCommit || !self.text.length) return;
    NSString *value = self.text;
    self.text = @"";
    self.onCommit(@{@"text": value});
  });
}
- (void)unmarkText {
  [super unmarkText];
  [self commitIfReady];
}
- (void)deleteBackward {
  if (self.hasText || self.markedTextRange) [super deleteBackward];
  else if (self.onCommit) self.onCommit(@{@"key": @"delete"});
}
- (BOOL)textFieldShouldReturn:(UITextField *)field {
  if (field.markedTextRange) return YES;
  if (field.hasText) [self commitIfReady];
  else if (self.onCommit) self.onCommit(@{@"key": @"return"});
  return NO;
}
@end

@interface MulticaLiveInputManager : RCTViewManager
@end
@implementation MulticaLiveInputManager
RCT_EXPORT_MODULE(MulticaLiveInput)
RCT_EXPORT_VIEW_PROPERTY(onCommit, RCTDirectEventBlock)
- (UIView *)view {
  return [[MulticaLiveField alloc] initWithFrame:CGRectZero];
}
@end
