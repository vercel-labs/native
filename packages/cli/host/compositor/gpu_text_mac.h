// The CoreText half of the GPU text path: the declarations gpu_text.h deliberately leaves out.
//
// A host that shapes with CoreText includes this beside gpu_text.h. Everything else in gpu_text.h
// (the face table, the run, the rasterizer the atlas calls) is platform-neutral, so the Vulkan and
// D3D12 hosts include only gpu_text.h.

#ifndef NATIVE_GPU_TEXT_MAC_H
#define NATIVE_GPU_TEXT_MAC_H

#include <CoreText/CoreText.h>

#include "gpu_text.h"

#ifdef __cplusplus
extern "C" {
#endif

/** The face id for a resolved font, adding it to the table on first use. */
uint32_t gpu_text_face_id(GpuTextFonts *fonts, CTFontRef font);

/** Emits the glyphs of one shaped line whose origin is `x` CSS px and whose baseline is `baseline`
 *  CSS px. Answers the number added, or -1 when the caller must wait (see wait_frame). Calling it
 *  again after the wait is safe: glyphs packed on the first pass are cache hits. */
int gpu_text_add_line(GpuTextRun *run, CTLineRef line, double x, double baseline);

#ifdef __cplusplus
}
#endif

#endif
