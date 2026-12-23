// The Linux host's image decoders and image table, driven directly: a header that names a picture
// past the size limits (16384 a side, 64 Mi pixels) is refused before anything is allocated for
// its pixels. The pictures refused here are within what the harness's address space could hold,
// so a decoder without the limits would decode them (a GIF's screen or
// first frame, a PNG's IHDR, a JPEG's frame), and an image the runtime releases frees its entry,
// which the next decode takes.
//
// Built by tests/linux-image-limits.ts with the same host sources and libraries an app links. The
// test images are made here, in memory, with the host's own libraries, then written into the
// directory the first argument names. Each line printed is `name id width height`.
#include <png.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>
#include <jpeglib.h>

int32_t host_image_load(const uint8_t *path, size_t path_len, int32_t oriented);
double host_image_width(int32_t id);
double host_image_height(int32_t id);
void host_image_release(int32_t id);

static const char *g_dir;

static void write_file(const char *name, const unsigned char *data, size_t n, char *path) {
  snprintf(path, 4096, "%s/%s", g_dir, name);
  FILE *f = fopen(path, "wb");
  if (!f) exit(2);
  fwrite(data, 1, n, f);
  fclose(f);
}

static int32_t load_named(const char *name, const unsigned char *data, size_t n) {
  char path[4096];
  write_file(name, data, n, path);
  int32_t id = host_image_load((const uint8_t *)path, strlen(path), 1);
  printf("%s %d %.0f %.0f\n", name, id, host_image_width(id), host_image_height(id));
  return id;
}

/** A GIF with a two-colour table, a screen of sw × sh and one frame of fw × fh holding one pixel's
 *  worth of image data. */
static size_t gif(unsigned char *out, const char *signature, int sw, int sh, int fw, int fh) {
  size_t n = 0;
  memcpy(out, signature, 6);
  n = 6;
  out[n++] = sw & 255; out[n++] = sw >> 8; out[n++] = sh & 255; out[n++] = sh >> 8;
  out[n++] = 0x80; out[n++] = 0; out[n++] = 0;
  out[n++] = 255; out[n++] = 0; out[n++] = 0; out[n++] = 0; out[n++] = 0; out[n++] = 255;
  out[n++] = 0x2c;
  out[n++] = 0; out[n++] = 0; out[n++] = 0; out[n++] = 0;
  out[n++] = fw & 255; out[n++] = fw >> 8; out[n++] = fh & 255; out[n++] = fh >> 8;
  out[n++] = 0;
  out[n++] = 2; // LZW minimum code size: 3-bit codes, clear 4, end 5
  // Every pixel is index 0 after a clear code, so the code size never grows. A frame too large to
  // be decoded gets one pixel's worth: it is refused before its data is read.
  int pixels = fw * fh <= 64 ? fw * fh : 1;
  unsigned char lzw[128];
  size_t bytes = 0;
  unsigned acc = 0;
  int bits = 0;
  for (int k = 0; k <= pixels * 2; k++) {
    unsigned code = k == pixels * 2 ? 5u : (k % 2 == 0 ? 4u : 0u);
    acc |= code << bits;
    bits += 3;
    while (bits >= 8) {
      lzw[bytes++] = (unsigned char)(acc & 255);
      acc >>= 8;
      bits -= 8;
    }
  }
  if (bits > 0) lzw[bytes++] = (unsigned char)acc;
  out[n++] = (unsigned char)bytes;
  memcpy(out + n, lzw, bytes);
  n += bytes;
  out[n++] = 0;
  out[n++] = 0x3b;
  return n;
}

/** A 4 × 4 PNG whose IHDR is rewritten to name w × h, with its CRC made right again. */
static unsigned char *png(int w, int h, size_t *size) {
  png_image img;
  memset(&img, 0, sizeof(img));
  img.version = PNG_IMAGE_VERSION;
  img.width = 4;
  img.height = 4;
  img.format = PNG_FORMAT_RGBA;
  unsigned char pixels[4 * 4 * 4];
  memset(pixels, 200, sizeof(pixels));
  png_alloc_size_t n = 0;
  if (!png_image_write_to_memory(&img, NULL, &n, 0, pixels, 0, NULL)) exit(3);
  unsigned char *out = (unsigned char *)malloc(n);
  if (!png_image_write_to_memory(&img, out, &n, 0, pixels, 0, NULL)) exit(3);
  const unsigned char dims[8] = {(unsigned char)(w >> 24), (unsigned char)(w >> 16), (unsigned char)(w >> 8), (unsigned char)w,
                                 (unsigned char)(h >> 24), (unsigned char)(h >> 16), (unsigned char)(h >> 8), (unsigned char)h};
  memcpy(out + 16, dims, 8);
  uLong crc = crc32(0, out + 12, 17);
  out[29] = (unsigned char)(crc >> 24);
  out[30] = (unsigned char)(crc >> 16);
  out[31] = (unsigned char)(crc >> 8);
  out[32] = (unsigned char)crc;
  *size = n;
  return out;
}

/** A 16 × 16 JPEG whose frame header is rewritten to name w × h. */
static unsigned char *jpeg(int w, int h, unsigned long *size) {
  struct jpeg_compress_struct info;
  struct jpeg_error_mgr err;
  info.err = jpeg_std_error(&err);
  jpeg_create_compress(&info);
  unsigned char *out = NULL;
  *size = 0;
  jpeg_mem_dest(&info, &out, size);
  info.image_width = 16;
  info.image_height = 16;
  info.input_components = 3;
  info.in_color_space = JCS_RGB;
  jpeg_set_defaults(&info);
  jpeg_start_compress(&info, TRUE);
  unsigned char row[16 * 3];
  memset(row, 120, sizeof(row));
  while (info.next_scanline < 16) {
    JSAMPROW r = row;
    jpeg_write_scanlines(&info, &r, 1);
  }
  jpeg_finish_compress(&info);
  jpeg_destroy_compress(&info);
  for (unsigned long i = 2; i + 9 < *size; i++) {
    if (out[i] == 0xff && out[i + 1] == 0xc0) {
      out[i + 5] = (unsigned char)(h >> 8);
      out[i + 6] = (unsigned char)h;
      out[i + 7] = (unsigned char)(w >> 8);
      out[i + 8] = (unsigned char)w;
      break;
    }
  }
  return out;
}

int main(int argc, char **argv) {
  if (argc < 2) return 1;
  g_dir = argv[1];
  setvbuf(stdout, NULL, _IONBF, 0);
  unsigned char buf[256];
  size_t n;

  // With NATIVE_TEST_JPEG_FATAL set, the JPEG decoder raises a fatal error partway through its
  // scanlines: the load fails, and LeakSanitizer (the harness is built with it) finds nothing the
  // decode allocated left behind.
  if (argc > 2 && strcmp(argv[2], "jpeg-fatal") == 0) {
    unsigned long jn = 0;
    unsigned char *j = jpeg(64, 64, &jn);
    load_named("fatal.jpg", j, jn);
    free(j);
    return 0;
  }

  n = gif(buf, "GIF89a", 2, 2, 2, 2);
  int32_t small = load_named("small.gif", buf, n);
  n = gif(buf, "GIF89a", 16384, 8192, 1, 1);
  load_named("screen.gif", buf, n);
  n = gif(buf, "GIF00a", 16384, 8192, 1, 1);
  load_named("signature.gif", buf, n);
  n = gif(buf, "GIF89a", 2, 2, 65535, 65535);
  load_named("frame.gif", buf, n);

  size_t pn = 0;
  unsigned char *p = png(4, 4, &pn);
  load_named("small.png", p, pn);
  free(p);
  p = png(60000, 60000, &pn);
  load_named("big.png", p, pn);
  free(p);

  unsigned long jn = 0;
  unsigned char *j = jpeg(16, 16, &jn);
  load_named("small.jpg", j, jn);
  free(j);
  j = jpeg(16384, 9000, &jn);
  load_named("big.jpg", j, jn);
  free(j);

  // A released image frees its entry: it reports no size, loading its path decodes it afresh, and
  // that decode takes the freed entry rather than growing the table.
  host_image_release(small);
  printf("released %d %.0f %.0f\n", small, host_image_width(small), host_image_height(small));
  host_image_release(small); // a second release is a no-op
  n = gif(buf, "GIF89a", 3, 3, 3, 3);
  load_named("small.gif", buf, n);
  return 0;
}
