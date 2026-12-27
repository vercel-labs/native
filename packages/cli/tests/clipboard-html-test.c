// The CF_HTML payload a Windows host puts on the clipboard: the header's offsets land on the
// markup, a document past the length a fixed stack buffer held is written whole, bytes outside
// ASCII survive, and the terminator follows the last byte. Portable C, built with the sanitizers
// by tests/clipboard-html.ts, so the framing is checked on every platform the suite runs on.

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clipboard-html.h"

static int failed = 0;

static void check(const char *name, int ok, const char *detail) {
  if (!ok) failed++;
  if (ok || !detail || *detail == '\0') printf("%s %s\n", ok ? "ok  " : "FAIL", name);
  else printf("%s %s (%s)\n", ok ? "ok  " : "FAIL", name, detail);
}

static void report(const char *what, const char *label, int ok, const char *detail) {
  char name[192];
  snprintf(name, sizeof name, "%s %s", what, label);
  check(name, ok, detail);
}

/** The number after `field` in a payload, or SIZE_MAX where the field or its digits are missing. */
static size_t offset_after(const char *payload, const char *field) {
  const char *at = strstr(payload, field);
  char *end = NULL;
  if (!at) return SIZE_MAX;
  at += strlen(field);
  unsigned long long value = strtoull(at, &end, 10);
  if (end == at || *end != '\r') return SIZE_MAX;
  return (size_t)value;
}

static void check_payload(const char *what, const char *html, size_t html_len) {
  char detail[192];
  size_t size = cf_html_size(html_len);
  char *payload = size != 0 ? (char *)malloc(size) : NULL;
  if (size == 0 || payload == NULL || !cf_html_write(payload, size, html, html_len)) {
    report(what, "writes", 0, "cf_html_write failed");
    free(payload);
    return;
  }
  report(what, "writes", 1, "");

  size_t header_len = cf_html_size(0) - 1;
  snprintf(detail, sizeof detail, "payload %zu bytes, header %zu, markup %zu", size, header_len, html_len);
  report(what, "is sized from the markup", size == header_len + html_len + 1, detail);

  size_t start_html = offset_after(payload, "StartHTML:");
  size_t end_html = offset_after(payload, "EndHTML:");
  size_t start_fragment = offset_after(payload, "StartFragment:");
  size_t end_fragment = offset_after(payload, "EndFragment:");

  snprintf(detail, sizeof detail, "StartHTML %zu, StartFragment %zu, header %zu", start_html, start_fragment, header_len);
  report(what, "starts the markup at the header's end", start_html == header_len && start_fragment == header_len, detail);

  snprintf(detail, sizeof detail, "EndHTML %zu, EndFragment %zu, markup end %zu", end_html, end_fragment, header_len + html_len);
  report(what, "ends the markup after its last byte", end_html == header_len + html_len && end_fragment == end_html, detail);

  report(what, "carries the markup byte for byte",
         start_html <= size && end_html <= size && memcmp(payload + start_html, html, html_len) == 0, "memcmp");

  snprintf(detail, sizeof detail, "length %zu, size %zu", strlen(payload), size);
  report(what, "terminates the payload", payload[size - 1] == '\0' && strlen(payload) == size - 1, detail);

  // A paste reads from StartFragment to the end, so it gets the markup back and never the header.
  report(what, "reads back as the fragment", start_fragment <= size && strlen(payload + start_fragment) == html_len,
         "strlen(payload + StartFragment)");

  // A buffer one byte short is refused instead of written past.
  if (html_len > 0) {
    char *small = (char *)malloc(size);
    if (small != NULL) {
      memcpy(small, "keep", 5);
      report(what, "refuses a short buffer", cf_html_write(small, size - 1, html, html_len) == 0 && memcmp(small, "keep", 5) == 0,
             "wrote into a short buffer");
      free(small);
    }
  }

  free(payload);
}

int main(void) {
  const char *short_markup = "<b>hello</b>";
  check_payload("short markup", short_markup, strlen(short_markup));

  // Text outside the BMP: an emoji, a CJK Extension B character, and a character inside it.
  const char *supplementary = "<p>\xf0\x9f\x98\x80 \xf0\xa0\x80\x80 \xe4\xb8\xad</p>";
  check_payload("supplementary text", supplementary, strlen(supplementary));

  // Markup past the 2,048 bytes the old fixed buffer dropped: every byte is written.
  size_t big_len = 3000 + strlen("<p>row 999</p>");
  char *big = (char *)malloc(big_len + 1);
  if (big == NULL) return 1;
  size_t at = 0;
  for (int row = 0; at < big_len; row++) at += (size_t)snprintf(big + at, big_len + 1 - at, "<p>row %d</p>", row);
  check_payload("long markup", big, big_len);
  free(big);

  size_t header_len = cf_html_size(0) - 1;
  check("the zeros header has a length", header_len > 0, "header_len == 0");

  // What the read path finds: a written payload names its own fragment, and a block no writer would
  // produce — fields cut off, numbers past the block, offsets out of order — names none.
  const char *sample = "<i>x</i>";
  size_t sample_size = cf_html_size(strlen(sample));
  char *sample_payload = (char *)malloc(sample_size);
  if (sample_payload != NULL) {
    cf_html_write(sample_payload, sample_size, sample, strlen(sample));
    size_t sample_len = strlen(sample_payload);
    size_t inner = 0;
    const char *fragment = cf_html_fragment(sample_payload, sample_len, &inner);
    check("a written payload names its own fragment", fragment == sample_payload + header_len && inner == strlen(sample),
          "fragment");
    check("a block cut before the field names no fragment", cf_html_fragment(sample_payload, 14, &inner) == NULL, "");
    check("a field without digits names no offset",
          cf_html_field("StartFragment:\r\n", strlen("StartFragment:\r\n"), "StartFragment:") == SIZE_MAX, "");
    check("an offset past the block names no offset",
          cf_html_field("StartFragment:9999999999\r\n", strlen("StartFragment:9999999999\r\n"), "StartFragment:") == SIZE_MAX,
          "");

    // The digits are read within the block: a copy that ends two digits in reads those two and
    // stops, which the sanitizer would catch a read past.
    const char *digits = strstr(sample_payload, "StartFragment:") + strlen("StartFragment:");
    size_t cut = (size_t)(digits - sample_payload) + 2;
    char *cut_block = (char *)malloc(cut);
    if (cut_block != NULL) {
      memcpy(cut_block, sample_payload, cut);
      check("digits are read within the block", cf_html_field(cut_block, cut, "StartFragment:") == 0, "");
      free(cut_block);
    }

    const char *needles = "abc";
    check("a needle at the block's edge is found", cf_html_find(needles, 3, "c") == needles + 2, "");
    check("a needle past the block's edge isn't found", cf_html_find(needles, 3, "d") == NULL, "");
    check("a needle straddling the block's edge isn't found", cf_html_find(needles, 3, "bcd") == NULL, "");
    free(sample_payload);
  }

  // A fragment that ends at an <!--EndFragment--> marker is trimmed to the markup before it, and
  // offsets that don't land inside the block in order name nothing.
  const char *content = "<b>x</b>";
  const char *marker = "<!--EndFragment-->";
  char marked[256];
  size_t marked_end = header_len + strlen(content) + strlen(marker);
  size_t marked_len = (size_t)snprintf(marked, sizeof marked, CF_HTML_HEADER_FORMAT,
                                       (unsigned long long)header_len, (unsigned long long)marked_end,
                                       (unsigned long long)header_len, (unsigned long long)marked_end);
  memcpy(marked + marked_len, content, strlen(content));
  memcpy(marked + marked_len + strlen(content), marker, strlen(marker));
  size_t inner = 0;
  const char *fragment = cf_html_fragment(marked, marked_len + strlen(content) + strlen(marker), &inner);
  check("a fragment ending at its marker is trimmed to the markup",
        fragment == marked + header_len && inner == strlen(content), "fragment");

  char reversed[256];
  size_t reversed_len = (size_t)snprintf(reversed, sizeof reversed, CF_HTML_HEADER_FORMAT,
                                         (unsigned long long)header_len, (unsigned long long)header_len,
                                         (unsigned long long)header_len + 20, (unsigned long long)header_len);
  check("offsets out of order name no fragment", cf_html_fragment(reversed, reversed_len, &inner) == NULL, "");
  check("an offset past the block names no fragment", cf_html_fragment(reversed, header_len + 2, &inner) == NULL, "");

  // The header's ten digits bound the offsets it can name, and the size says so rather than
  // writing a header whose offsets run past the markup.
  if (sizeof(size_t) >= 8) {
    check("the widest offset the header holds still sizes",
          cf_html_size((size_t)(CF_HTML_MAX_OFFSET - header_len)) != 0, "size == 0");
    check("one byte past the widest offset has no size",
          cf_html_size((size_t)(CF_HTML_MAX_OFFSET - header_len + 1)) == 0, "size != 0");
  }
  check("an unsized payload writes nothing", cf_html_write((char[]){0}, 1, "x", CF_HTML_MAX_OFFSET) == 0, "wrote anyway");

  printf(failed == 0 ? "\nall passed\n" : "\n%d failed\n", failed);
  return failed == 0 ? 0 : 1;
}
