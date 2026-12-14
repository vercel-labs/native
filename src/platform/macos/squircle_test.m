/* Headless pixel checks for drawing paths that bypass direct AppKit fills. */
#import "appkit_host.m"
#include <assert.h>

/* These unrelated host services are implemented by Zig in apps. */
native_sdk_update_verify_result_t native_sdk_update_verify_feed(
    const char *envelope, size_t envelope_len,
    const char *public_key, size_t public_key_len,
    const char *bundle_id, size_t bundle_id_len,
    const char *current_version, size_t current_version_len,
    const char *target, size_t target_len,
    char *version_out, size_t version_capacity,
    char *archive_url_out, size_t archive_url_capacity,
    char *release_notes_out, size_t release_notes_capacity) {
    abort();
}
int native_sdk_update_verify_archive(const char *path, size_t path_len, uint64_t expected_bytes, const char *sha256, size_t sha256_len) {
    abort();
}

int main(void) {
    @autoreleasepool {
        NativeSdkMetalSurfaceView *view = [[NativeSdkMetalSurfaceView alloc] initWithFrame:NSMakeRect(0, 0, 40, 40)];
        if (!view.canvasColorSpace) view.canvasColorSpace = CGColorSpaceCreateDeviceRGB();
        NSArray *rect = @[@0, @0, @40, @40];
        NSArray *masks = @[@{@"rect":rect, @"radius":@[@20, @20, @20, @20, @"squircle"]}];
        NSDictionary *cmd = @{@"kind":@"fill_rect_solid", @"bounds":rect, @"clip":rect, @"masks":masks,
                             @"paint":@{@"kind":@"color", @"color":@[@1, @1, @1, @1]}, @"shape":@{@"kind":@"rect", @"rect":rect}};
        NativeSdkPacketCommandRaster *entry = [view rasterCacheBuildEntryForCommand:cmd kind:cmd[@"kind"] scale:1 pixelWidth:40 pixelHeight:40];
        assert(entry);
        CFDataRef pixels = CGDataProviderCopyData(CGImageGetDataProvider(entry.image));
        const UInt8 *bytes = CFDataGetBytePtr(pixels);
        assert(bytes[3] == 0 && bytes[(5 * 40 + 5) * 4 + 3] == 255);
        CFRelease(pixels);
        uint8_t rgba[40 * 40 * 4] = {0};
        rgba[3] = rgba[(20 * 40 + 20) * 4 + 3] = 255;
        CGContextRef bitmap = CGBitmapContextCreate(rgba, 40, 40, 8, 160, view.canvasColorSpace, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        [NSGraphicsContext setCurrentContext:[NSGraphicsContext graphicsContextWithCGContext:bitmap flipped:YES]];
        assert(NativeSdkPacketDrawCommand((@{@"kind":@"blur", @"masks":masks, @"effect":@{@"kind":@"blur", @"rect":rect, @"radius":@3}}), bitmap, 1, NO, NSZeroRect, nil));
        assert(rgba[3] == 255 && rgba[(20 * 40 + 20) * 4 + 3] < 255);
        [NSGraphicsContext setCurrentContext:nil];
        CGContextRelease(bitmap);
    }
    return 0;
}
