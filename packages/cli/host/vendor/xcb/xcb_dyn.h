// The XCB shim's own entry point: whether libxcb and libxcb-randr could be loaded.
#ifndef NATIVE_XCB_DYN_H
#define NATIVE_XCB_DYN_H

#ifdef __cplusplus
extern "C" {
#endif

int linux_xcb_loaded(void);

#ifdef __cplusplus
}
#endif

#endif
