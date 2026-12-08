// decodeAudioData's decoders. WAV is read here, MPEG audio by minimp3 (CC0) and Ogg Vorbis by
// stb_vorbis (public domain / MIT), both vendored as single files with their licences. On macOS
// AudioToolbox reads what it can from the file's own container, which is where AAC and M4A come
// from; the other platforms leave those formats to their own follow-up.
//
// Every decoder produces planar float32 at the file's own rate; a buffer for a context with a
// different rate is resampled linearly on the way in, as decodeAudioData specifies.
//
// The file is untrusted, so each decoder plans its sizes before it allocates: the rates, the frame
// cap and the WAV header walk are in audio-decode-plan.h, and every decoder fills planar buffers
// it grows within that cap rather than trusting a length the file states.

#include <limits.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "audio.h"
#include "audio-decode-plan.h"

#define MINIMP3_IMPLEMENTATION
#define MINIMP3_FLOAT_OUTPUT
#define MINIMP3_NO_SIMD
#include "vendor/minimp3.h"
#define STB_VORBIS_HEADER_ONLY
#include "vendor/stb_vorbis.c"

#if defined(__APPLE__)
#include <AudioToolbox/AudioToolbox.h>
#endif

typedef struct {
  float *left;
  float *right;
  int channels;
  int frames;
  double rate;
} Decoded;

static void decoded_free(Decoded *d) {
  free(d->left);
  free(d->right);
  memset(d, 0, sizeof(*d));
}

// ---------------------------------------------------------------------------
// WAV (RIFF/WAVE, PCM and IEEE float)

static int decode_wav(const uint8_t *data, size_t len, Decoded *out) {
  AudioWavHeader h;
  if (audio_parse_wav_header(data, len, AUDIO_MAX_FRAMES, &h) != 0) return -1;
  // The header bounds the count; the byte cap confirms the two buffers below are within budget.
  if (!audio_decoded_bytes_ok(h.frames, h.channels)) return -1;
  size_t frames = h.frames;
  size_t bytes = (size_t)(h.bits / 8);
  float *l = (float *)malloc(frames * sizeof(float));
  float *r = h.channels > 1 ? (float *)malloc(frames * sizeof(float)) : NULL;
  if (l == NULL || (h.channels > 1 && r == NULL)) {
    free(l);
    free(r);
    return -1;
  }
  const uint8_t *p = h.pcm;
  for (size_t i = 0; i < frames; i++) {
    for (uint16_t ch = 0; ch < h.channels; ch++) {
      float v = 0;
      if (h.format == 3 && h.bits == 32) {
        float f;
        memcpy(&f, p, 4);
        v = f;
      } else if (h.format == 3 && h.bits == 64) {
        double dbl;
        memcpy(&dbl, p, 8);
        v = (float)dbl;
      } else if (h.bits == 8) {
        v = ((float)p[0] - 128.0f) / 128.0f;
      } else if (h.bits == 16) {
        v = (float)(int16_t)audio_le16(p) / 32768.0f;
      } else if (h.bits == 24) {
        int32_t s = (int32_t)((uint32_t)p[0] << 8 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 24) >> 8;
        v = (float)s / 8388608.0f;
      } else if (h.bits == 32) {
        v = (float)(int32_t)audio_le32(p) / 2147483648.0f;
      }
      if (ch == 0) l[i] = v;
      else r[i] = v;
      p += bytes;
    }
  }
  out->left = l;
  out->right = r;
  out->channels = (int)h.channels;
  out->frames = (int)frames;
  out->rate = (double)h.rate;
  return 0;
}

// ---------------------------------------------------------------------------
// MPEG audio (minimp3)

static int decode_mp3(const uint8_t *data, size_t len, Decoded *out) {
  if (len > AUDIO_MAX_ENCODED_BYTES) return -1;
  mp3dec_t dec;
  mp3dec_init(&dec);
  mp3dec_frame_info_t info;
  float frame[MINIMP3_MAX_SAMPLES_PER_FRAME];
  float *l = NULL, *r = NULL;
  size_t capacity = 0, frames = 0;
  int channels = 0;
  double rate = 0;
  size_t pos = 0;
  while (pos + 4 <= len) {
    size_t left = len - pos;
    int avail = left > (size_t)INT_MAX ? INT_MAX : (int)left;
    int samples = mp3dec_decode_frame(&dec, data + pos, avail, frame, &info);
    if (info.frame_bytes <= 0) break;
    // A frame the buffer doesn't fully hold ends the stream rather than being read past its end.
    if ((size_t)info.frame_bytes > left) break;
    pos += (size_t)info.frame_bytes;
    if (samples <= 0) continue;
    if (channels == 0) {
      if (info.channels < 1 || info.channels > 2) goto fail;
      if (!audio_rate_valid((double)info.hz)) goto fail;
      channels = info.channels;
      rate = (double)info.hz;
      if (audio_checked_capacity(0, (size_t)samples, AUDIO_MAX_FRAMES, &capacity) != 0) goto fail;
      l = (float *)malloc(capacity * sizeof(float));
      if (channels > 1) r = (float *)malloc(capacity * sizeof(float));
      if (l == NULL || (channels > 1 && r == NULL)) goto fail;
    } else if (info.channels != channels || (double)info.hz != rate) {
      // One stream has one channel layout and one rate.
      goto fail;
    }
    if ((size_t)samples > AUDIO_MAX_FRAMES - frames) goto fail;
    if (frames + (size_t)samples > capacity) {
      size_t grown = 0;
      if (audio_checked_capacity(capacity, frames + (size_t)samples, AUDIO_MAX_FRAMES, &grown) != 0) goto fail;
      float *nl = (float *)realloc(l, grown * sizeof(float));
      if (nl == NULL) goto fail;
      l = nl;
      if (channels > 1) {
        float *nr = (float *)realloc(r, grown * sizeof(float));
        if (nr == NULL) goto fail;
        r = nr;
      }
      capacity = grown;
    }
    for (int i = 0; i < samples; i++) {
      l[frames] = frame[(size_t)i * (size_t)channels];
      if (channels > 1) r[frames] = frame[(size_t)i * (size_t)channels + 1];
      frames++;
    }
  }
  if (frames == 0 || channels == 0) goto fail;
  out->left = l;
  out->right = channels > 1 ? r : NULL;
  out->channels = channels;
  out->frames = (int)frames;
  out->rate = rate;
  return 0;
fail:
  free(l);
  free(r);
  return -1;
}

// ---------------------------------------------------------------------------
// Ogg Vorbis (stb_vorbis)

static int decode_vorbis(const uint8_t *data, size_t len, Decoded *out) {
  if (len > AUDIO_MAX_ENCODED_BYTES || len > (size_t)INT_MAX) return -1;
  int error = 0;
  stb_vorbis *v = stb_vorbis_open_memory(data, (int)len, &error, NULL);
  if (v == NULL) return -1;
  float *l = NULL, *r = NULL;
  stb_vorbis_info info = stb_vorbis_get_info(v);
  int channels = info.channels;
  if (channels < 1 || channels > 2 || !audio_rate_valid((double)info.sample_rate)) {
    stb_vorbis_close(v);
    return -1;
  }
  // The stream's own count sizes the first allocation; the decode below enforces the cap on what
  // it actually produces. The 64-bit count is checked before it is narrowed.
  stb_vorbis_int64 total = stb_vorbis_stream_length_in_samples64(v);
  if (total <= 0 || (uint64_t)total > (uint64_t)AUDIO_MAX_FRAMES) {
    stb_vorbis_close(v);
    return -1;
  }
  size_t hint = (size_t)total > 4096 ? (size_t)total : 4096;
  size_t capacity = 0;
  if (audio_checked_capacity(0, hint, AUDIO_MAX_FRAMES, &capacity) != 0) {
    stb_vorbis_close(v);
    return -1;
  }
  l = (float *)malloc(capacity * sizeof(float));
  if (channels > 1) r = (float *)malloc(capacity * sizeof(float));
  if (l == NULL || (channels > 1 && r == NULL)) {
    free(l);
    free(r);
    stb_vorbis_close(v);
    return -1;
  }
  size_t frames = 0;
  for (;;) {
    int chans = 0;
    float **planar = NULL;
    int got = stb_vorbis_get_frame_float(v, &chans, &planar);
    if (got <= 0) {
      // Zero is the end of the stream, but it is also what a failed decode returns: only the
      // library's own error says which.
      if (stb_vorbis_get_error(v) != VORBIS__no_error) goto fail;
      break;
    }
    if (chans != channels) goto fail;
    if ((size_t)got > AUDIO_MAX_FRAMES - frames) goto fail;
    if (frames + (size_t)got > capacity) {
      size_t grown = 0;
      if (audio_checked_capacity(capacity, frames + (size_t)got, AUDIO_MAX_FRAMES, &grown) != 0) goto fail;
      float *nl = (float *)realloc(l, grown * sizeof(float));
      if (nl == NULL) goto fail;
      l = nl;
      if (channels > 1) {
        float *nr = (float *)realloc(r, grown * sizeof(float));
        if (nr == NULL) goto fail;
        r = nr;
      }
      capacity = grown;
    }
    for (int i = 0; i < got; i++) {
      l[frames + (size_t)i] = planar[0][i];
      if (channels > 1) r[frames + (size_t)i] = planar[1][i];
    }
    frames += (size_t)got;
  }
  if (frames == 0) goto fail;
  stb_vorbis_close(v);
  out->left = l;
  out->right = channels > 1 ? r : NULL;
  out->channels = channels;
  out->frames = (int)frames;
  out->rate = (double)info.sample_rate;
  return 0;
fail:
  free(l);
  free(r);
  stb_vorbis_close(v);
  return -1;
}

// ---------------------------------------------------------------------------
// Platform containers (AAC and M4A on macOS)

#if defined(__APPLE__)

typedef struct {
  const uint8_t *data;
  SInt64 len;
} MemoryFile;

static OSStatus memory_read(void *client, SInt64 position, UInt32 request, void *buffer, UInt32 *actual) {
  MemoryFile *m = (MemoryFile *)client;
  if (position < 0 || position >= m->len) {
    *actual = 0;
    return noErr;
  }
  SInt64 left = m->len - position;
  UInt32 n = left < (SInt64)request ? (UInt32)left : request;
  memcpy(buffer, m->data + position, n);
  *actual = n;
  return noErr;
}

static SInt64 memory_size(void *client) { return ((MemoryFile *)client)->len; }

static int decode_platform(const uint8_t *data, size_t len, Decoded *out) {
  if (len > AUDIO_MAX_ENCODED_BYTES) return -1;
  MemoryFile mem;
  mem.data = data;
  mem.len = (SInt64)len;
  AudioFileID file = NULL;
  if (AudioFileOpenWithCallbacks(&mem, memory_read, NULL, memory_size, NULL, 0, &file) != noErr) {
    return -1;
  }
  ExtAudioFileRef ef = NULL;
  if (ExtAudioFileWrapAudioFileID(file, false, &ef) != noErr) {
    AudioFileClose(file);
    return -1;
  }
  AudioStreamBasicDescription file_fmt;
  UInt32 size = sizeof(file_fmt);
  SInt64 total_frames = 0;
  if (ExtAudioFileGetProperty(ef, kExtAudioFileProperty_FileDataFormat, &size, &file_fmt) != noErr) {
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  size = sizeof(total_frames);
  if (ExtAudioFileGetProperty(ef, kExtAudioFileProperty_FileLengthFrames, &size, &total_frames) != noErr) {
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  UInt32 channels = file_fmt.mChannelsPerFrame;
  double rate = file_fmt.mSampleRate;
  if (channels < 1 || channels > 2 || !audio_rate_valid(rate)) {
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  if (total_frames <= 0 || (size_t)total_frames > AUDIO_MAX_FRAMES) {
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  AudioStreamBasicDescription client;
  memset(&client, 0, sizeof(client));
  client.mSampleRate = rate;
  client.mFormatID = kAudioFormatLinearPCM;
  client.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  client.mChannelsPerFrame = channels;
  client.mBitsPerChannel = 32;
  client.mFramesPerPacket = 1;
  client.mBytesPerFrame = channels * 4;
  client.mBytesPerPacket = channels * 4;
  if (ExtAudioFileSetProperty(ef, kExtAudioFileProperty_ClientDataFormat, sizeof(client), &client) != noErr) {
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  size_t hint = (size_t)total_frames > 4096 ? (size_t)total_frames : 4096;
  size_t capacity = 0;
  if (audio_checked_capacity(0, hint, AUDIO_MAX_FRAMES, &capacity) != 0) {
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  const UInt32 block = 4096;
  float *l = (float *)malloc(capacity * sizeof(float));
  float *r = channels > 1 ? (float *)malloc(capacity * sizeof(float)) : NULL;
  float *scratch = (float *)malloc((size_t)block * (size_t)channels * sizeof(float));
  if (l == NULL || (channels > 1 && r == NULL) || scratch == NULL) {
    free(l);
    free(r);
    free(scratch);
    ExtAudioFileDispose(ef);
    AudioFileClose(file);
    return -1;
  }
  size_t frames = 0;
  // The container's frame count is only a first size: the loop reads to a zero-frame end of stream,
  // so a track whose metadata under-reports still decodes in full.
  for (;;) {
    if (frames == capacity) {
      if (capacity == AUDIO_MAX_FRAMES) {
        // The track filled the cap: one more frame means it is longer than the cap allows.
        AudioBufferList probe;
        probe.mNumberBuffers = 1;
        probe.mBuffers[0].mNumberChannels = channels;
        probe.mBuffers[0].mDataByteSize = client.mBytesPerFrame;
        probe.mBuffers[0].mData = scratch;
        UInt32 got = 1;
        if (ExtAudioFileRead(ef, &got, &probe) != noErr || got > 0) goto fail;
        break;
      }
      size_t grown = 0;
      if (audio_checked_capacity(capacity, capacity + 1, AUDIO_MAX_FRAMES, &grown) != 0) goto fail;
      float *nl = (float *)realloc(l, grown * sizeof(float));
      if (nl == NULL) goto fail;
      l = nl;
      if (channels > 1) {
        float *nr = (float *)realloc(r, grown * sizeof(float));
        if (nr == NULL) goto fail;
        r = nr;
      }
      capacity = grown;
    }
    UInt32 want = (UInt32)(capacity - frames);
    if (want > block) want = block;
    AudioBufferList list;
    list.mNumberBuffers = 1;
    list.mBuffers[0].mNumberChannels = channels;
    list.mBuffers[0].mDataByteSize = want * client.mBytesPerFrame;
    list.mBuffers[0].mData = scratch;
    UInt32 got = want;
    if (ExtAudioFileRead(ef, &got, &list) != noErr) goto fail;
    if (got == 0) break;
    for (UInt32 i = 0; i < got; i++) {
      l[frames + i] = scratch[(size_t)i * (size_t)channels];
      if (channels > 1) r[frames + i] = scratch[(size_t)i * (size_t)channels + 1];
    }
    frames += got;
  }
  free(scratch);
  ExtAudioFileDispose(ef);
  AudioFileClose(file);
  if (frames == 0) {
    free(l);
    free(r);
    return -1;
  }
  out->left = l;
  out->right = channels > 1 ? r : NULL;
  out->channels = (int)channels;
  out->frames = (int)frames;
  out->rate = rate;
  return 0;
fail:
  free(l);
  free(r);
  free(scratch);
  ExtAudioFileDispose(ef);
  AudioFileClose(file);
  return -1;
}

#else

static int decode_platform(const uint8_t *data, size_t len, Decoded *out) {
  (void)data;
  (void)len;
  (void)out;
  return -1;
}

#endif

// ---------------------------------------------------------------------------
// The FFI entry point

/** Decodes a file into a flat stereo pair at the context's rate. */
static int decode_any(const uint8_t *data, size_t len, Decoded *out) {
  if (len >= 12 && memcmp(data, "RIFF", 4) == 0 && memcmp(data + 8, "WAVE", 4) == 0) {
    return decode_wav(data, len, out);
  }
  if (len >= 4 && memcmp(data, "OggS", 4) == 0) {
    return decode_vorbis(data, len, out);
  }
  if (len >= 3 && (memcmp(data, "ID3", 3) == 0 || ((data[0] & 0xFF) == 0xFF && (data[1] & 0xE0) == 0xE0))) {
    return decode_mp3(data, len, out);
  }
  if (decode_platform(data, len, out) == 0) return 0;
  // Some WAVs hide their tags before RIFF; try the platform's reader, then a bare WAV scan.
  return decode_wav(data, len, out);
}

/**
 * One channel of `in` resampled to `n` frames, `n` having come from audio_resampled_frames. The
 * source index stays inside the input, so the ends of the track repeat their edge sample.
 */
static float *resample_linear(const float *in, size_t frames, double from, double to, size_t n) {
  if (in == NULL || frames == 0 || n == 0) return NULL;
  float *out = (float *)malloc(n * sizeof(float));
  if (out == NULL) return NULL;
  for (size_t i = 0; i < n; i++) {
    double pos = (double)i * from / to;
    size_t i0;
    if (!(pos > 0.0)) i0 = 0;
    else if (pos >= (double)(frames - 1)) i0 = frames - 1;
    else i0 = (size_t)pos;
    size_t i1 = i0 + 1 < frames ? i0 + 1 : frames - 1;
    double frac = pos - (double)i0;
    out[i] = (float)(in[i0] + (in[i1] - in[i0]) * frac);
  }
  return out;
}

int32_t host_audio_decode(int32_t context_id, const uint8_t *data, size_t len) {
  AudioContext *c = audio_context_get(context_id);
  if (c == NULL || data == NULL || len < 4) return -1;
  if (len > AUDIO_MAX_ENCODED_BYTES) return -1;
  double target = audio_context_rate(c);
  if (!audio_rate_valid(target)) return -1;
  Decoded decoded;
  memset(&decoded, 0, sizeof(decoded));
  if (decode_any(data, len, &decoded) != 0) return -1;
  int channels = decoded.channels > 1 ? 2 : 1;
  size_t frames = (size_t)decoded.frames;
  float *left = decoded.left;
  float *right = decoded.right;
  decoded.left = NULL;
  decoded.right = NULL;
  if (channels == 1) {
    free(right);
    right = NULL;
  }
  // The plan holds the source count, the resampled count and both byte sizes to the caps. A rate
  // that differs at all is resampled: a near-equal one still shifts the frame count.
  size_t planned = 0;
  if (audio_decode_plan(frames, (unsigned)channels, decoded.rate, target, AUDIO_MAX_FRAMES, &planned) != 0) goto fail;
  if (decoded.rate != target) {
    size_t n = planned;
    // One channel at a time, so the source a channel came from is freed before the next resample
    // allocates.
    float *rl = resample_linear(left, frames, decoded.rate, target, n);
    if (rl == NULL) goto fail;
    free(left);
    left = rl;
    if (channels > 1) {
      float *rr = resample_linear(right, frames, decoded.rate, target, n);
      if (rr == NULL) goto fail;
      free(right);
      right = rr;
    }
    frames = n;
  }
  if (frames == 0 || frames > (size_t)INT_MAX) goto fail;
  // The plan sized these buffers, so the context takes them as they are: no second copy of the
  // decoded PCM, and no silent allocation to copy into.
  int32_t id = audio_buffer_adopt(c, channels, (int)frames, target, left, right);
  if (id < 0) goto fail;
  return id;
fail:
  free(left);
  free(right);
  decoded_free(&decoded);
  return -1;
}
