// Planning a decode before it allocates anything: the sample rates the engine accepts, the
// per-call caps every decoder works within, and the RIFF/WAVE header walk the WAV decoder shares
// with its tests.
//
// A decoder reads an untrusted file, so every number it takes from the file is checked against the
// caps here before a buffer is sized from it. The header is portable and header-only, so the C test
// in tests/audio-decode-limits-test.c exercises the same code the decoder runs.

#ifndef NATIVE_AUDIO_DECODE_PLAN_H
#define NATIVE_AUDIO_DECODE_PLAN_H

#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// The engine's sample-rate policy: a context, and so a decode target, works at 3 kHz to 768 kHz.
#define AUDIO_MIN_RATE 3000.0
#define AUDIO_MAX_RATE 768000.0

// The caps a decode plans within: the encoded bytes one call reads, the frames it keeps per
// channel, and the bytes one stage's planar float32 buffers take across up to two channels. They
// follow what a browser decodes: an hour of 44.1 kHz or 48 kHz stereo audio is 158,760,000 or
// 172,800,000 frames and at most 1.38 GB of file as 32-bit PCM. The frame cap holds that hour
// with room past it, the encoded cap is the frame cap at the 8 bytes a 32-bit stereo frame takes
// (PCM16, PCM24, PCM32 and float32 all fit inside it for the hour), and the byte cap bounds the
// buffers of one decode stage, both channels together, at 2 GiB. A size from the file is checked
// with subtraction or division, so it can't overflow the count a buffer is sized from.
#define AUDIO_MAX_FRAMES ((size_t)200000000u)
#define AUDIO_MAX_ENCODED_BYTES (AUDIO_MAX_FRAMES * (size_t)8u)
#define AUDIO_MAX_DECODED_BYTES ((size_t)2u * 1024u * 1024u * 1024u)

/** Whether a sample rate is one the engine accepts. */
static inline int audio_rate_valid(double rate) {
  return isfinite(rate) && rate >= AUDIO_MIN_RATE && rate <= AUDIO_MAX_RATE;
}

/**
 * Whether `frames` of `channels` float32 samples fit the decoded byte cap. Dividing the cap keeps
 * the check from computing a product that could overflow before it is compared.
 */
static inline int audio_decoded_bytes_ok(size_t frames, unsigned channels) {
  if (channels < 1 || channels > 2) return 0;
  return frames <= AUDIO_MAX_DECODED_BYTES / sizeof(float) / (size_t)channels;
}

/**
 * The frames a resample from `from` to `to` produces, rounded to nearest and at least one. Fails
 * when either rate is out of range, the source is empty, the budget is above `AUDIO_MAX_FRAMES`,
 * or the result would pass `max_frames`.
 */
static inline int audio_resampled_frames(size_t frames, double from, double to, size_t max_frames,
                                         size_t *out_frames) {
  if (out_frames == NULL) return -1;
  if (!audio_rate_valid(from) || !audio_rate_valid(to)) return -1;
  // A budget inside the module cap is exact as a double and in range as a size_t. A larger one,
  // SIZE_MAX in particular, can round up past the largest size_t and leave the cast undefined.
  if (max_frames > AUDIO_MAX_FRAMES) return -1;
  if (frames == 0 || frames > max_frames) return -1;
  double scaled = floor((double)frames * to / from + 0.5);
  if (!isfinite(scaled) || scaled < 0.0 || scaled > (double)max_frames) return -1;
  *out_frames = scaled < 1.0 ? (size_t)1 : (size_t)scaled;
  return 0;
}

/**
 * The frames a decode keeps at the target rate: the budget and the source count and its bytes
 * checked against the caps, then the resampled count and its bytes checked the same way. A plan is
 * either a size both stages allow or a failure, so an expansion past the caps never reaches an
 * allocation.
 */
static inline int audio_decode_plan(size_t frames, unsigned channels, double from, double to,
                                    size_t max_frames, size_t *out_frames) {
  if (out_frames == NULL) return -1;
  if (!audio_rate_valid(from) || !audio_rate_valid(to)) return -1;
  if (max_frames > AUDIO_MAX_FRAMES) return -1;
  if (frames == 0 || frames > max_frames) return -1;
  if (!audio_decoded_bytes_ok(frames, channels)) return -1;
  if (from == to) {
    *out_frames = frames;
    return 0;
  }
  size_t resampled = 0;
  if (audio_resampled_frames(frames, from, to, max_frames, &resampled) != 0) return -1;
  if (!audio_decoded_bytes_ok(resampled, channels)) return -1;
  *out_frames = resampled;
  return 0;
}

/**
 * Grows `current` until it holds `needed`, doubling and never passing `max_frames`. Fails rather
 * than wrapping when the growth would exceed the cap, so a decoded size can't overflow the count a
 * buffer is allocated from.
 */
static inline int audio_checked_capacity(size_t current, size_t needed, size_t max_frames,
                                         size_t *out_cap) {
  if (out_cap == NULL || needed > max_frames) return -1;
  size_t cap = current == 0 ? 4096 : current;
  if (cap > max_frames) cap = max_frames;
  while (cap < needed) {
    if (cap > max_frames / 2) {
      cap = max_frames;
      break;
    }
    cap *= 2;
  }
  if (cap < needed) return -1;
  *out_cap = cap;
  return 0;
}

/** The parts of a WAV file the decoder needs: the PCM payload and how it is laid out. */
typedef struct {
  const uint8_t *pcm;
  size_t bytes;
  size_t frames;
  uint32_t rate;
  uint16_t channels;
  uint16_t format; // 1 = integer PCM, 3 = IEEE float (both once WAVE_FORMAT_EXTENSIBLE resolves)
  uint16_t bits;
  uint16_t block_align;
} AudioWavHeader;

static inline uint16_t audio_le16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

static inline uint32_t audio_le32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

/** The 14 bytes after the subformat's 16-bit tag in the KSDATAFORMAT_SUBTYPE_* GUIDs. */
static const uint8_t audio_ks_subformat_tail[14] = {
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
};

static inline int audio_wav_bits_ok(uint16_t format, uint16_t bits) {
  if (format == 1) return bits == 8 || bits == 16 || bits == 24 || bits == 32;
  if (format == 3) return bits == 32 || bits == 64;
  return 0;
}

/**
 * Reads a RIFF/WAVE header: walks the chunks with remaining-length subtraction, takes the `fmt `
 * and `data` chunks, and checks everything a buffer would be sized from. Fails on a truncated
 * header, payload or padding byte, on a format other than the PCM and float layouts the decoder
 * converts, and on a payload longer than `max_frames`. Nothing is allocated here.
 */
static inline int audio_parse_wav_header(const uint8_t *data, size_t len, size_t max_frames,
                                         AudioWavHeader *out) {
  if (data == NULL || out == NULL) return -1;
  if (len < 12 || memcmp(data, "RIFF", 4) != 0 || memcmp(data + 8, "WAVE", 4) != 0) return -1;
  // The RIFF field is the body's size after the 8-byte header, and the body is all this walks:
  // a size past the file is truncated, and a size that leaves part of the body unread is too.
  uint32_t riff_size = audio_le32(data + 4);
  if (riff_size < 4) return -1;
  if ((size_t)riff_size > len - 8) return -1;
  size_t pos = 12;
  size_t riff_end = 8 + (size_t)riff_size;
  size_t remaining = riff_end - pos;
  int have_fmt = 0;
  uint16_t format = 0, channels = 0, bits = 0, block_align = 0;
  uint32_t rate = 0;
  const uint8_t *pcm = NULL;
  size_t pcm_len = 0;
  while (remaining >= 8) {
    const uint8_t *id = data + pos;
    uint32_t size = audio_le32(data + pos + 4);
    pos += 8;
    remaining -= 8;
    // The payload has to be in the file: the subtraction can't wrap however large `size` is.
    if ((size_t)size > remaining) return -1;
    const uint8_t *payload = data + pos;
    if (memcmp(id, "fmt ", 4) == 0 && !have_fmt) {
      if (size < 16) return -1;
      format = audio_le16(payload);
      channels = audio_le16(payload + 2);
      rate = audio_le32(payload + 4);
      block_align = audio_le16(payload + 12);
      bits = audio_le16(payload + 14);
      if (format == 0xFFFE) {
        // WAVE_FORMAT_EXTENSIBLE: the real format is the subformat GUID's first field, and cbSize
        // has to cover the extension fields the chunk actually holds.
        if (size < 40) return -1;
        uint16_t cb = audio_le16(payload + 16);
        if (cb < 22 || (uint32_t)cb > size - 18u) return -1;
        uint16_t sub = audio_le16(payload + 24);
        if (memcmp(payload + 26, audio_ks_subformat_tail, sizeof(audio_ks_subformat_tail)) != 0) return -1;
        if (sub != 1 && sub != 3) return -1;
        format = sub;
      }
      have_fmt = 1;
    } else if (memcmp(id, "data", 4) == 0 && pcm == NULL) {
      pcm = payload;
      pcm_len = (size_t)size;
    }
    size_t advance = (size_t)size;
    if (advance > remaining) return -1;
    remaining -= advance;
    pos += advance;
    if ((advance & 1u) != 0) {
      // A chunk with an odd payload is followed by a pad byte. A chunk with more behind it has to
      // carry one; a terminal chunk that ends the body at the file's end may leave it out, which is
      // what CPython's wave module writes.
      if (remaining >= 1) {
        remaining -= 1;
        pos += 1;
      } else if (pos < len) {
        pos += 1;
      }
    }
  }
  // Bytes left inside the RIFF body are a chunk header cut short.
  if (remaining != 0) return -1;
  if (!have_fmt || pcm == NULL) return -1;
  if (channels < 1 || channels > 2) return -1;
  if (!audio_rate_valid((double)rate)) return -1;
  if (!audio_wav_bits_ok(format, bits)) return -1;
  size_t frame_bytes = (size_t)(bits / 8) * (size_t)channels;
  if (frame_bytes == 0 || (size_t)block_align != frame_bytes) return -1;
  // The payload has to end on a whole frame.
  if (pcm_len % frame_bytes != 0) return -1;
  size_t frames = pcm_len / frame_bytes;
  if (frames == 0 || frames > max_frames) return -1;
  out->pcm = pcm;
  out->bytes = pcm_len;
  out->frames = frames;
  out->rate = rate;
  out->channels = channels;
  out->format = format;
  out->bits = bits;
  out->block_align = block_align;
  return 0;
}

#endif
