// The decoder's planning layer (host/audio-decode-plan.h): the sample-rate policy, the frame cap,
// the checked growth and the RIFF/WAVE header walk, all of which decide a decode's buffer sizes
// before anything is allocated. Built with ASan and UBSan by tests/audio-decode-limits.ts, so an
// over-read past a chunk or an overflow in a size is a failed run.

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "audio-decode-plan.h"

static int failures = 0;

static void check(const char *name, int ok) {
  if (!ok) failures++;
  printf("%s %s\n", ok ? "ok  " : "FAIL", name);
}

static void put16(uint8_t *p, unsigned v) {
  p[0] = (uint8_t)(v & 255u);
  p[1] = (uint8_t)((v >> 8) & 255u);
}

static void put32(uint8_t *p, unsigned long v) {
  p[0] = (uint8_t)(v & 255u);
  p[1] = (uint8_t)((v >> 8) & 255u);
  p[2] = (uint8_t)((v >> 16) & 255u);
  p[3] = (uint8_t)((v >> 24) & 255u);
}

typedef struct {
  unsigned tag;       // 1 = PCM, 3 = IEEE float, 0xFFFE = extensible
  unsigned sub;       // subformat tag when extensible
  unsigned channels;
  unsigned rate;
  unsigned bits;
  unsigned long data_bytes;
  int extensible;     // write a 40-byte extensible fmt chunk
  int bad_guid;       // flip a byte of the subformat GUID
  int bad_cbsize;     // claim more extension bytes than the chunk holds
  int short_ext;      // claim the extensible fmt chunk is 16 bytes
  int pad;            // write the pad byte after an odd data chunk
  int follow_chunk;   // write a LIST chunk after the data chunk
  size_t trailing;    // bytes appended inside the RIFF body after the last chunk
  unsigned long chunk_size_override; // non-zero: that value in the data chunk's size field
  unsigned long riff_override;       // non-zero: that value in the RIFF size field
} WavSpec;

static size_t build_wav(uint8_t *out, WavSpec s) {
  size_t pos = 12;
  unsigned long fmt_size = s.extensible ? 40ul : 16ul;
  unsigned bytes_per_sample = s.bits / 8;
  memcpy(out, "RIFF", 4);
  put32(out + 4, 0);
  memcpy(out + 8, "WAVE", 4);
  memcpy(out + pos, "fmt ", 4);
  put32(out + pos + 4, s.short_ext ? 16ul : fmt_size);
  pos += 8;
  put16(out + pos, s.tag);
  put16(out + pos + 2, s.channels);
  put32(out + pos + 4, s.rate);
  put32(out + pos + 8, s.rate * s.channels * bytes_per_sample);
  put16(out + pos + 12, s.channels * bytes_per_sample);
  put16(out + pos + 14, s.bits);
  if (s.extensible) {
    put16(out + pos + 16, s.bad_cbsize ? 24 : 22);
    put16(out + pos + 18, s.bits);
    put32(out + pos + 20, 0);
    put16(out + pos + 24, s.sub);
    memcpy(out + pos + 26, audio_ks_subformat_tail, sizeof(audio_ks_subformat_tail));
    if (s.bad_guid) out[pos + 30] ^= 0xFFu;
  }
  pos += fmt_size;
  memcpy(out + pos, "data", 4);
  put32(out + pos + 4, s.chunk_size_override != 0 ? s.chunk_size_override : s.data_bytes);
  pos += 8;
  memset(out + pos, 0, s.data_bytes);
  pos += s.data_bytes;
  if ((s.data_bytes & 1ul) != 0 && s.pad) out[pos++] = 0;
  if (s.follow_chunk) {
    memcpy(out + pos, "LIST", 4);
    put32(out + pos + 4, 4);
    pos += 8;
    memset(out + pos, 0, 4);
    pos += 4;
  }
  if (s.trailing > 0) {
    memset(out + pos, 0x5A, s.trailing);
    pos += s.trailing;
  }
  put32(out + 4, s.riff_override != 0 ? s.riff_override : (unsigned long)(pos - 8));
  return pos;
}

static WavSpec pcm(unsigned rate, unsigned channels, unsigned bits, unsigned long frames) {
  WavSpec s;
  memset(&s, 0, sizeof(s));
  s.tag = 1;
  s.channels = channels;
  s.rate = rate;
  s.bits = bits;
  s.data_bytes = frames * channels * (bits / 8);
  s.pad = 1;
  return s;
}

static int wav_ok(const uint8_t *bytes, size_t len, size_t max_frames, AudioWavHeader *h) {
  return audio_parse_wav_header(bytes, len, max_frames, h) == 0;
}

int main(void) {
  uint8_t buf[8192];
  AudioWavHeader h;

  // The engine's sample-rate policy: 3 kHz to 768 kHz, inclusive.
  check("3000 Hz is a supported rate", audio_rate_valid(3000.0));
  check("8000 Hz is a supported rate", audio_rate_valid(8000.0));
  check("44100 Hz is a supported rate", audio_rate_valid(44100.0));
  check("48000 Hz is a supported rate", audio_rate_valid(48000.0));
  check("768000 Hz is a supported rate", audio_rate_valid(768000.0));
  check("2999 Hz is rejected", !audio_rate_valid(2999.0));
  check("768001 Hz is rejected", !audio_rate_valid(768001.0));
  check("0 Hz is rejected", !audio_rate_valid(0.0));
  check("NaN is rejected", !audio_rate_valid(NAN));
  check("infinity is rejected", !audio_rate_valid(INFINITY));
  check("a negative rate is rejected", !audio_rate_valid(-1.0));

  // Resampling: the target count is rounded once, in double, and capped. The widest expansion the
  // rate policy allows is 3 kHz to 768 kHz, a factor of 256, so a source at a 256th of the cap
  // already fills it.
  size_t n = 0;
  check("44.1 kHz to 48 kHz rounds to nearest", audio_resampled_frames(1000, 44100.0, 48000.0, AUDIO_MAX_FRAMES, &n) == 0 && n == 1088);
  check("a resample never drops the last frame", audio_resampled_frames(1, 44100.0, 8000.0, AUDIO_MAX_FRAMES, &n) == 0 && n == 1);
  check("3000 to 768000 at 781250 frames fits the cap", audio_resampled_frames(781250, 3000.0, 768000.0, AUDIO_MAX_FRAMES, &n) == 0 && n == AUDIO_MAX_FRAMES);
  check("3000 to 768000 at 781251 frames is over the cap", audio_resampled_frames(781251, 3000.0, 768000.0, AUDIO_MAX_FRAMES, &n) != 0);
  check("an empty source is rejected", audio_resampled_frames(0, 44100.0, 48000.0, AUDIO_MAX_FRAMES, &n) != 0);
  check("a source over the cap is rejected", audio_resampled_frames(AUDIO_MAX_FRAMES + 1, 44100.0, 48000.0, AUDIO_MAX_FRAMES, &n) != 0);
  check("an out-of-range source rate is rejected", audio_resampled_frames(1000, 100.0, 48000.0, AUDIO_MAX_FRAMES, &n) != 0);
  check("an out-of-range target rate is rejected", audio_resampled_frames(1000, 44100.0, 1.0, AUDIO_MAX_FRAMES, &n) != 0);
  check("a custom budget caps the target", audio_resampled_frames(100, 48000.0, 48000.0, 50, &n) != 0);
  check("a SIZE_MAX budget is rejected", audio_resampled_frames(1000, 48000.0, 48000.0, SIZE_MAX, &n) != 0);
  check("a fractional rate is inside the policy", audio_rate_valid(44100.4));
  check("a near-equal rate still plans a resample", audio_resampled_frames(1000, 44100.4, 44100.0, AUDIO_MAX_FRAMES, &n) == 0 && n == 1000);
  check("a near-equal rate still shifts the frame count", audio_resampled_frames(100000, 44100.4, 44100.0, AUDIO_MAX_FRAMES, &n) == 0 && n == 99999);

  // The decoded byte cap covers an hour of stereo float32, and the counts it refuses are refused
  // by division, so a count near the cap can't overflow the product it would have been compared to.
  check("an hour of 48 kHz stereo fits the byte cap", audio_decoded_bytes_ok(172800000, 2));
  check("an hour of 48 kHz mono fits the byte cap", audio_decoded_bytes_ok(172800000, 1));
  check("no channels is not a decoded size", !audio_decoded_bytes_ok(1000, 0));
  check("three channels are not a decoded size", !audio_decoded_bytes_ok(1000, 3));
  check("a count past the byte cap is rejected", !audio_decoded_bytes_ok(AUDIO_MAX_DECODED_BYTES / sizeof(float) + 1, 1));
  check("a SIZE_MAX count is rejected", !audio_decoded_bytes_ok(SIZE_MAX, 2));
  check("the encoded cap holds an hour of 32-bit stereo PCM", AUDIO_MAX_ENCODED_BYTES >= (size_t)172800000u * 8u);

  // The whole plan, for the durations a browser decodes without complaint: ten minutes and an hour
  // of 44.1 kHz and 48 kHz stereo audio, at their own rate and resampled to the other.
  size_t planned = 0;
  check("ten minutes of 44.1 kHz stereo plans", audio_decode_plan(26460000, 2, 44100.0, 44100.0, AUDIO_MAX_FRAMES, &planned) == 0 && planned == 26460000);
  check("ten minutes of 44.1 kHz stereo resamples to 48 kHz", audio_decode_plan(26460000, 2, 44100.0, 48000.0, AUDIO_MAX_FRAMES, &planned) == 0 && planned == 28800000);
  check("an hour of 44.1 kHz stereo plans", audio_decode_plan(158760000, 2, 44100.0, 44100.0, AUDIO_MAX_FRAMES, &planned) == 0 && planned == 158760000);
  check("an hour of 44.1 kHz stereo resamples to 48 kHz", audio_decode_plan(158760000, 2, 44100.0, 48000.0, AUDIO_MAX_FRAMES, &planned) == 0 && planned == 172800000);
  check("an hour of 48 kHz stereo plans", audio_decode_plan(172800000, 2, 48000.0, 48000.0, AUDIO_MAX_FRAMES, &planned) == 0 && planned == 172800000);
  check("an hour of 48 kHz stereo resamples to 44.1 kHz", audio_decode_plan(172800000, 2, 48000.0, 44100.0, AUDIO_MAX_FRAMES, &planned) == 0 && planned == 158760000);

  // The plans that stay refused: an hour of low-rate audio expanded 256x, counts past the frame
  // cap, an empty or wrongly channelled source, and a caller's own smaller budget.
  check("an hour of 3 kHz audio can't resample to 768 kHz", audio_decode_plan(10800000, 2, 3000.0, 768000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan over the frame cap fails", audio_decode_plan(AUDIO_MAX_FRAMES + 1, 2, 48000.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan whose resample leaves the frame cap fails", audio_decode_plan(AUDIO_MAX_FRAMES, 2, 44100.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan with no channels fails", audio_decode_plan(1000, 0, 48000.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan with three channels fails", audio_decode_plan(1000, 3, 48000.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan with SIZE_MAX frames fails", audio_decode_plan(SIZE_MAX, 2, 48000.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("an empty source fails", audio_decode_plan(0, 2, 48000.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan under a smaller budget fails", audio_decode_plan(1000, 2, 48000.0, 48000.0, 500, &planned) != 0);
  check("a plan with an out-of-range source rate fails", audio_decode_plan(1000, 2, 100.0, 48000.0, AUDIO_MAX_FRAMES, &planned) != 0);
  check("a plan with a SIZE_MAX budget fails", audio_decode_plan(1000, 2, 44100.0, 48000.0, SIZE_MAX, &planned) != 0);

  // Checked growth: doubling, never past the cap, never wrapping.
  size_t cap = 0;
  check("growth starts at one block", audio_checked_capacity(0, 100, AUDIO_MAX_FRAMES, &cap) == 0 && cap == 4096);
  check("growth doubles to fit", audio_checked_capacity(4096, 5000, AUDIO_MAX_FRAMES, &cap) == 0 && cap == 8192);
  check("growth stops at the cap", audio_checked_capacity(0, AUDIO_MAX_FRAMES, AUDIO_MAX_FRAMES, &cap) == 0 && cap == AUDIO_MAX_FRAMES);
  check("growth past the cap fails", audio_checked_capacity(0, AUDIO_MAX_FRAMES + 1, AUDIO_MAX_FRAMES, &cap) != 0);
  check("growth from the cap fails", audio_checked_capacity(AUDIO_MAX_FRAMES, AUDIO_MAX_FRAMES + 1, AUDIO_MAX_FRAMES, &cap) != 0);
  check("growth with a huge need fails", audio_checked_capacity(0, SIZE_MAX, AUDIO_MAX_FRAMES, &cap) != 0);

  // A canonical 8 kHz mono PCM WAV.
  size_t len = build_wav(buf, pcm(8000, 1, 16, 4));
  check("an 8 kHz mono WAV parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.frames == 4 && h.channels == 1 && h.rate == 8000);
  check("its payload starts after the header", h.pcm == buf + 44 && h.bytes == 8);

  // Rates the policy rejects, at the edges of the accepted range.
  for (unsigned rate = 0; rate <= 1; rate++) {
    unsigned hz = rate == 0 ? 1u : 100u;
    len = build_wav(buf, pcm(hz, 1, 16, 4));
    check(hz == 1 ? "a 1 Hz WAV is rejected" : "a 100 Hz WAV is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  }
  len = build_wav(buf, pcm(2999, 1, 16, 4));
  check("a 2999 Hz WAV is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  len = build_wav(buf, pcm(3000, 1, 16, 4));
  check("a 3000 Hz WAV parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  len = build_wav(buf, pcm(768000, 1, 16, 4));
  check("a 768000 Hz WAV parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.rate == 768000);
  len = build_wav(buf, pcm(768001, 1, 16, 4));
  check("a 768001 Hz WAV is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));

  // Chunk walking: sizes that would wrap a 32-bit cursor, truncation, and padding.
  WavSpec big = pcm(8000, 1, 16, 4);
  big.chunk_size_override = 0xFFFFFFFFu;
  len = build_wav(buf, big);
  check("a 0xFFFFFFFF data size is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  len = build_wav(buf, pcm(8000, 1, 16, 4));
  check("a header cut short is rejected", !wav_ok(buf, 10, AUDIO_MAX_FRAMES, &h));
  check("a payload cut short is rejected", !wav_ok(buf, len - 2, AUDIO_MAX_FRAMES, &h));
  WavSpec odd = pcm(8000, 1, 8, 3);
  len = build_wav(buf, odd);
  check("an odd payload with its pad byte parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.frames == 3);
  odd.pad = 0;
  len = build_wav(buf, odd);
  check("a terminal odd chunk may end the file without a pad byte", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.frames == 3);
  WavSpec odd_mid = pcm(8000, 1, 8, 3);
  odd_mid.follow_chunk = 1;
  len = build_wav(buf, odd_mid);
  check("an odd chunk with another behind it keeps its pad byte", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.frames == 3);
  WavSpec odd_missing = pcm(8000, 1, 8, 3);
  odd_missing.pad = 0;
  odd_missing.follow_chunk = 1;
  len = build_wav(buf, odd_missing);
  check("an odd chunk with another behind it and no pad byte is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  check("a chunk header cut short is rejected", !wav_ok(buf, 16, AUDIO_MAX_FRAMES, &h));

  // The RIFF field bounds the walk: a body that leaves part of itself unread, one longer than the
  // file, and bytes trailing inside the body are all malformed.
  WavSpec short_body = pcm(8000, 1, 16, 4);
  short_body.riff_override = 4;
  len = build_wav(buf, short_body);
  check("a RIFF size that leaves the body unread is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec long_body = pcm(8000, 1, 16, 4);
  long_body.riff_override = 4096;
  len = build_wav(buf, long_body);
  check("a RIFF size past the file is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec trailing = pcm(8000, 1, 16, 4);
  trailing.trailing = 4;
  len = build_wav(buf, trailing);
  check("a trailing chunk header cut short is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));

  // The accepted sample layouts, and the ones the decoder doesn't convert.
  len = build_wav(buf, pcm(8000, 1, 8, 4));
  check("8-bit PCM parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.bits == 8);
  len = build_wav(buf, pcm(8000, 2, 24, 4));
  check("24-bit stereo PCM parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.channels == 2 && h.bits == 24);
  len = build_wav(buf, pcm(8000, 1, 32, 4));
  check("32-bit PCM parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.bits == 32);
  WavSpec f32 = pcm(8000, 1, 32, 4);
  f32.tag = 3;
  len = build_wav(buf, f32);
  check("32-bit float parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.format == 3);
  WavSpec f64 = pcm(8000, 1, 64, 4);
  f64.tag = 3;
  len = build_wav(buf, f64);
  check("64-bit float parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.format == 3 && h.bits == 64);
  WavSpec adpcm = pcm(8000, 1, 16, 4);
  adpcm.tag = 2;
  len = build_wav(buf, adpcm);
  check("a non-PCM format is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec f16 = pcm(8000, 1, 16, 4);
  f16.tag = 3;
  len = build_wav(buf, f16);
  check("16-bit float is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec pcm20 = pcm(8000, 1, 20, 4);
  pcm20.data_bytes = 4 * 2;
  len = build_wav(buf, pcm20);
  check("20-bit PCM is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));

  // Channels and block alignment.
  WavSpec none = pcm(8000, 0, 16, 4);
  len = build_wav(buf, none);
  check("no channels is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec three = pcm(8000, 3, 16, 4);
  len = build_wav(buf, three);
  check("three channels are rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  len = build_wav(buf, pcm(8000, 2, 16, 4));
  buf[32] = 3; // block align disagrees with bits * channels
  check("a wrong block alignment is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));

  // WAVE_FORMAT_EXTENSIBLE, whose real format is the subformat GUID.
  WavSpec ext = pcm(8000, 1, 16, 4);
  ext.tag = 0xFFFE;
  ext.sub = 1;
  ext.extensible = 1;
  len = build_wav(buf, ext);
  check("an extensible PCM WAV parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.format == 1 && h.bits == 16);
  ext.sub = 3;
  ext.bits = 32;
  ext.data_bytes = 16;
  len = build_wav(buf, ext);
  check("an extensible float WAV parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.format == 3);
  ext.bad_guid = 1;
  len = build_wav(buf, ext);
  check("a wrong subformat GUID is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec ext_short = pcm(8000, 1, 16, 4);
  ext_short.tag = 0xFFFE;
  ext_short.sub = 1;
  ext_short.extensible = 1;
  ext_short.short_ext = 1;
  len = build_wav(buf, ext_short);
  check("a short extensible fmt chunk is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec ext_cb = pcm(8000, 1, 16, 4);
  ext_cb.tag = 0xFFFE;
  ext_cb.sub = 1;
  ext_cb.extensible = 1;
  ext_cb.bad_cbsize = 1;
  len = build_wav(buf, ext_cb);
  check("a cbSize past the fmt chunk is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));
  WavSpec ext_bad = pcm(8000, 1, 16, 4);
  ext_bad.tag = 0xFFFE;
  ext_bad.sub = 2;
  ext_bad.extensible = 1;
  len = build_wav(buf, ext_bad);
  check("an extensible unknown subformat is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));

  // The frame cap, including a caller's own smaller budget.
  len = build_wav(buf, pcm(8000, 1, 16, 100));
  check("a WAV under the cap parses", wav_ok(buf, len, AUDIO_MAX_FRAMES, &h) && h.frames == 100);
  check("a WAV over a smaller budget is rejected", !wav_ok(buf, len, 10, &h));
  check("a WAV at a smaller budget parses", wav_ok(buf, len, 100, &h) && h.frames == 100);

  // A data chunk that ends part way through a frame is malformed.
  WavSpec partial = pcm(8000, 1, 16, 4);
  partial.data_bytes = 7;
  len = build_wav(buf, partial);
  check("a partial trailing frame is rejected", !wav_ok(buf, len, AUDIO_MAX_FRAMES, &h));

  printf(failures == 0 ? "\nall passed\n" : "\n%d failed\n", failures);
  return failures == 0 ? 0 : 1;
}
