//go:build darwin && cgo

package daemon

/*
#cgo LDFLAGS: -framework ApplicationServices -framework CoreFoundation
#include <ApplicationServices/ApplicationServices.h>

// Only compare the focused element and its geometry. Never request its text.
static bool desktopTextTarget(int x, int y) {
 if (!AXIsProcessTrusted()) return false;
 AXUIElementRef system = AXUIElementCreateSystemWide();
 if (!system) return false;
 AXUIElementSetMessagingTimeout(system, 0.08);
 CFTypeRef focus = NULL, role = NULL, position = NULL, size = NULL;
 bool matched = false;
 if (AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute, &focus) != kAXErrorSuccess ||
     !focus || CFGetTypeID(focus) != AXUIElementGetTypeID()) goto done;
 AXUIElementRef field = (AXUIElementRef)focus;
 AXUIElementSetMessagingTimeout(field, 0.08);
 if (AXUIElementCopyAttributeValue(field, kAXRoleAttribute, &role) != kAXErrorSuccess || !role) goto done;
 if (!CFEqual(role, kAXTextFieldRole) && !CFEqual(role, kAXTextAreaRole) && !CFEqual(role, kAXComboBoxRole)) goto done;
 if (AXUIElementCopyAttributeValue(field, kAXPositionAttribute, &position) != kAXErrorSuccess ||
     AXUIElementCopyAttributeValue(field, kAXSizeAttribute, &size) != kAXErrorSuccess ||
     !position || !size || CFGetTypeID(position) != AXValueGetTypeID() || CFGetTypeID(size) != AXValueGetTypeID()) goto done;
 CGPoint origin;
 CGSize dimensions;
 if (AXValueGetValue(position,kAXValueCGPointType,&origin) && AXValueGetValue(size,kAXValueCGSizeType,&dimensions)) {
   matched = CGRectContainsPoint((CGRect){origin, dimensions}, CGPointMake(x,y));
 }
done:
 if (size) CFRelease(size);
 if (position) CFRelease(position);
 if (role) CFRelease(role);
 if (focus) CFRelease(focus);
 CFRelease(system);
 return matched;
}
*/
import "C"

func desktopTextTarget(x, y int) bool {
	return bool(C.desktopTextTarget(C.int(x), C.int(y)))
}
