// The "HTML Format" payload Windows puts on the clipboard: a header naming byte offsets into the
// same buffer, then the markup. Browsers write the same shape, and an app pasting rich text reads
// the fragment the offsets name.
//
// Every offset is written ten digits wide, so the header's own length is fixed and can be written
// before the offsets are known. Sizing comes from the markup — not from a fixed buffer — so a long
// document is written whole, and the offsets can't outgrow their digits unnoticed: a payload whose
// offsets don't fit asks for zero bytes instead.
//
// The read side finds a field and reads its number within the block's own bytes, so a block another
// app wrote can't send a read past its end.
//
// Portable C: nothing here calls Windows, so tests/clipboard-html-test.c builds and checks the
// framing on any platform.

#ifndef NATIVE_CLIPBOARD_HTML_H
#define NATIVE_CLIPBOARD_HTML_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

/** The largest offset the header's ten digits hold, ending in the header's own length. */
#define CF_HTML_MAX_OFFSET 9999999999ull

/** The header with its offsets left as zeros: its length is the length of any filled header. */
#define CF_HTML_HEADER_FORMAT \
  "Version:0.9\r\nStartHTML:%010llu\r\nEndHTML:%010llu\r\nStartFragment:%010llu\r\nEndFragment:%010llu\r\n"

/** `needle` in the first `len` bytes of `hay`: NULL when it isn't there. */
static const char *cf_html_find(const char *hay, size_t len, const char *needle) {
  size_t n = strlen(needle);
  if (n == 0 || len < n) return NULL;
  for (size_t i = 0; i + n <= len; i++) {
    if (memcmp(hay + i, needle, n) == 0) return hay + i;
  }
  return NULL;
}

/** The number a header field names, read within the block's own bytes: SIZE_MAX when the field or
 *  its digits aren't there, or when the number is larger than any offset in the block. */
static size_t cf_html_field(const char *raw, size_t raw_len, const char *name) {
  const char *at = cf_html_find(raw, raw_len, name);
  if (!at) return SIZE_MAX;
  size_t i = (size_t)(at - raw) + strlen(name), start = i;
  size_t value = 0;
  for (; i < raw_len && raw[i] >= '0' && raw[i] <= '9'; i++) {
    value = value * 10 + (size_t)(raw[i] - '0');
    if (value > raw_len) return SIZE_MAX;
  }
  return i == start ? SIZE_MAX : value;
}

/** The header's byte length, which is also where the markup starts: 0 when it can't be written. */
static size_t cf_html_header_length(char *buf, size_t cap) {
  int n = snprintf(buf, cap, CF_HTML_HEADER_FORMAT, 0ull, 0ull, 0ull, 0ull);
  if (n <= 0 || (size_t)n >= cap) return 0;
  return (size_t)n;
}

/** The bytes a payload for `html_len` markup bytes takes, terminator included: 0 when the offsets
 *  don't fit the header's ten digits or the sum would wrap. */
static size_t cf_html_size(size_t html_len) {
  char header[128];
  size_t header_len = cf_html_header_length(header, sizeof header);
  if (header_len == 0) return 0;
  // EndHTML is the last offset written, so it is the one that has to fit.
  if ((unsigned long long)html_len > CF_HTML_MAX_OFFSET - header_len) return 0;
  if (html_len > SIZE_MAX - header_len - 1) return 0;
  return header_len + html_len + 1;
}

/** Writes the payload into `out`, which holds cf_html_size(html_len) bytes, and answers non-zero:
 *  zero when the offsets don't fit or `cap` is short of the size. The bytes are NUL-terminated. */
static int cf_html_write(void *out, size_t cap, const void *html, size_t html_len) {
  char header[128];
  size_t header_len = cf_html_header_length(header, sizeof header);
  size_t size = cf_html_size(html_len);
  if (size == 0 || cap < size) return 0;
  // The markup starts at the header's end and the fragment is the whole markup, so StartHTML and
  // StartFragment name the header's length, and EndHTML and EndFragment its end.
  size_t start = header_len;
  size_t end = start + html_len;
  char *dst = (char *)out;
  int n = snprintf(dst, cap, CF_HTML_HEADER_FORMAT,
                   (unsigned long long)start, (unsigned long long)end,
                   (unsigned long long)start, (unsigned long long)end);
  // A filled header that isn't the length the zeros reserved would put the offsets off the
  // markup, which an offset wider than its ten digits does.
  if (n <= 0 || (size_t)n != start) return 0;
  if (html_len > 0) memcpy(dst + start, html, html_len);
  dst[end] = '\0';
  return 1;
}

/** The fragment a payload names: its bytes inside `raw`, with *len its length, or NULL when the
 *  offsets don't name a place inside the block in order. A fragment that ends at an
 *  `<!--EndFragment-->` marker is trimmed to the markup before it. */
static const char *cf_html_fragment(const char *raw, size_t raw_len, size_t *len) {
  size_t start = cf_html_field(raw, raw_len, "StartFragment:");
  size_t end = cf_html_field(raw, raw_len, "EndFragment:");
  if (start == SIZE_MAX || end == SIZE_MAX || start > end || end > raw_len) return NULL;
  size_t n = end - start;
  const char *close = cf_html_find(raw + start, n, "<!--EndFragment-->");
  if (close != NULL) n = (size_t)(close - (raw + start));
  if (len != NULL) *len = n;
  return raw + start;
}

#endif
