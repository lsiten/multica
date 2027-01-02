#include <stdint.h>

typedef struct {
  uint32_t id, process_id, display_id;
  int32_t x, y, layer;
  double logical_width, logical_height, scale;
  int on_screen, regular_application, hidden, shareable;
  char title[256];
  char application_name[256];
  char bundle_identifier[128];
} VSShareableWindow;

int vs_list_windows(VSShareableWindow *out, uint32_t capacity,
                    uint32_t *count);

#ifdef __OBJC__
#import <ScreenCaptureKit/ScreenCaptureKit.h>
SCWindow *vs_find_window(SCShareableContent *content, uint32_t window_id,
                         uint32_t process_id);
SCDisplay *vs_window_display(SCWindow *window,
                             NSArray<SCDisplay *> *displays);
#endif
