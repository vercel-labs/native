// The File System Access folder handles' C core (host/fsa-dir.h), against a folder tree built to
// be attacked: entries swapped for links after they are opened, a folder replaced by one, and an
// ancestor of a folder replaced by a link to a folder the page never chose. Every operation must
// answer from the folder it was opened as, or refuse, and never reach the entry a link names.
// Needs only a C compiler, so it runs in the fast set.
//
//   node tests/fsa-dir.ts    (from packages/cli)

#include <stdio.h>
#include <string.h>

#include "fsa-dir.h"

#ifdef _WIN32

int main(void) {
  // The harness builds its attacks out of POSIX names (symlink, unlink, mkdir); the Windows host
  // runs the same code through its own calls, which the app-level test covers.
  printf("skipped: the folder handle attacks are built with POSIX calls\n");
  return 0;
}

#else

#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

static int failed = 0;

static void check(const char *name, int ok) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", name);
  if (!ok) failed++;
}

/** A path under the tree: `base` and one segment. */
static const char *at(char *out, size_t cap, const char *base, const char *part) {
  snprintf(out, cap, "%s/%s", base, part);
  return out;
}

static int write_text(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return 0;
  size_t len = strlen(text);
  ssize_t wrote = write(fd, text, len);
  close(fd);
  return wrote == (ssize_t)len;
}

static int read_text(const char *path, char *out, size_t cap) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return -1;
  ssize_t got = read(fd, out, cap - 1);
  close(fd);
  if (got < 0) return -1;
  out[got] = '\0';
  return (int)got;
}

/** A link at `path` naming `target`: what an attacker plants where a folder or a file was. */
static int link_to(const char *target, const char *path) {
  unlink(path);
  return symlink(target, path) == 0;
}

/** One entry a listing reported: its kind ("f"/"d") and its name. */
typedef struct {
  char kind;
  char name[256];
} Listed;

static Listed listed[64];
static int listed_count = 0;

static void listing_cb(const uint8_t *data, size_t len) {
  (void)len;
  const char *text = (const char *)data;
  const char *space = strchr(text + 1, ' ');
  if (space == NULL) return;
  if (listed_count >= 64) return;
  listed[listed_count].kind = text[0];
  snprintf(listed[listed_count].name, sizeof listed[listed_count].name, "%s", space + 1);
  listed_count++;
}

static int listed_kind(const char *name) {
  for (int i = 0; i < listed_count; i++) if (strcmp(listed[i].name, name) == 0) return listed[i].kind;
  return 0;
}

static uint8_t read_bytes[4096];
static size_t read_len = 0;

static void read_cb(const uint8_t *data, size_t len) {
  for (size_t i = 0; i < len && read_len + i < sizeof read_bytes - 1; i++) read_bytes[read_len + i] = data[i];
  read_len += len;
  read_bytes[read_len < sizeof read_bytes ? read_len : sizeof read_bytes - 1] = '\0';
}

int main(void) {
  char base[512];
  snprintf(base, sizeof base, "/tmp/native-fsa-dir-XXXXXX");
  if (mkdtemp(base) == NULL) {
    printf("FAIL: could not make a temporary tree\n");
    return 1;
  }

  char picked[600], private_dir[600], file[600], other[600], path[600], victim[600];
  at(picked, sizeof picked, base, "picked");
  at(private_dir, sizeof private_dir, base, "private");
  at(victim, sizeof victim, private_dir, "secret.txt");
  mkdir(picked, 0755);
  mkdir(private_dir, 0755);
  write_text(victim, "secret");
  at(file, sizeof file, picked, "mine.txt");
  write_text(file, "mine");
  at(other, sizeof other, picked, "sub");
  mkdir(other, 0755);
  at(path, sizeof path, other, "inner.txt");
  write_text(path, "inner");

  // The folder as the picker handed it over.
  char id[FSA_ID_CAP];
  int fd = -1;
  int status = fsa_open_dir(picked, &fd, id, sizeof id);
  check("a folder opens as a descriptor with an identity", status == FSA_OK && fd >= 0 && id[0] != '\0');
  char picked_id[FSA_ID_CAP];
  snprintf(picked_id, sizeof picked_id, "%s", id);

  listed_count = 0;
  status = fsa_list(fd, listing_cb);
  check("the folder lists its entries", status == FSA_OK && listed_count == 2);
  check("and says what kind each one is", listed_kind("mine.txt") == 'f' && listed_kind("sub") == 'd');

  // A link inside the folder is not an entry a page sees.
  at(path, sizeof path, picked, "link");
  check("an attacker can plant a link in the folder", link_to(victim, path));
  listed_count = 0;
  fsa_list(fd, listing_cb);
  check("a link is not listed", listed_kind("link") == 0 && listed_count == 2);
  char kind = 'o';
  check("a link is reported as one", fsa_stat_entry(fd, "link", &kind, NULL, 0, NULL, NULL) == FSA_OK && kind == 'l');
  check("a link is never opened", fsa_open_entry(fd, "link", 0, NULL, NULL, 0) != FSA_OK);

  // A file swapped for a link after the handle was made is refused, not followed.
  char mine_id[FSA_ID_CAP];
  int mine_fd = -1;
  check("the file opens through its folder", fsa_open_entry(fd, "mine.txt", 0, &mine_fd, mine_id, sizeof mine_id) == FSA_OK);
  fsa_close(mine_fd);
  check("the file can be swapped for a link", link_to(victim, file));
  read_len = 0;
  check("a read of a file now a link is refused", fsa_read(fd, "mine.txt", mine_id, read_cb) != FSA_OK);
  check("and no bytes of the link's target come back", read_len == 0);
  unlink(file);
  write_text(file, "mine");

  // A folder swapped for a link after it was opened is refused too.
  char sub_id[FSA_ID_CAP];
  int sub_fd = -1;
  check("a child folder opens through its folder", fsa_open_entry(fd, "sub", 1, &sub_fd, sub_id, sizeof sub_id) == FSA_OK);
  fsa_close(sub_fd);
  char sub_path[600];
  at(sub_path, sizeof sub_path, picked, "sub");
  char moved[600];
  at(moved, sizeof moved, picked, "sub-moved");
  rename(sub_path, moved);
  check("the child folder can be swapped for a link", link_to(private_dir, sub_path));
  check("a child folder now a link is refused", fsa_open_entry(fd, "sub", 1, NULL, NULL, 0) != FSA_OK);
  unlink(sub_path);
  rename(moved, sub_path);

  // A name is one segment: nothing walks up or out of the folder.
  check("a name that walks up is refused", fsa_open_entry(fd, "..", 1, NULL, NULL, 0) != FSA_OK);
  check("a name with a separator is refused", fsa_open_entry(fd, "../private", 1, NULL, NULL, 0) != FSA_OK);
  check("and cannot remove anything outside the folder",
        fsa_remove(fd, "../private", 1) != FSA_OK && access(private_dir, F_OK) == 0);

  // The folder itself replaced by a link: a fresh open is refused, and the descriptor that was
  // already open still reads the folder the user chose, never the link's target.
  char picked_aside[600];
  at(picked_aside, sizeof picked_aside, base, "picked-aside");
  rename(picked, picked_aside);
  check("the folder can be swapped for a link", link_to(private_dir, picked));
  check("a folder now a link is refused", fsa_open_dir(picked, NULL, NULL, 0) != FSA_OK);
  listed_count = 0;
  check("the open descriptor still lists the chosen folder", fsa_list(fd, listing_cb) == FSA_OK &&
        listed_kind("mine.txt") == 'f' && listed_kind("secret.txt") == 0);
  unlink(picked);
  rename(picked_aside, picked);

  // An ancestor replaced by a link: the final segment is still a real folder, which is what a check
  // of the last name alone misses. The identity is what catches it, and the runtime refuses.
  char share[600], hidden_picked[600], planted[600];
  at(share, sizeof share, base, "share");
  at(hidden_picked, sizeof hidden_picked, private_dir, "picked");
  at(planted, sizeof planted, hidden_picked, "secret.txt");
  mkdir(share, 0755);
  at(path, sizeof path, share, "picked");
  mkdir(path, 0755);
  char ancestor_id[FSA_ID_CAP];
  check("a folder below a shared parent opens", fsa_open_dir(path, NULL, ancestor_id, sizeof ancestor_id) == FSA_OK);
  // The attacker's own folder, put where the picked folder was by way of the shared parent.
  mkdir(hidden_picked, 0755);
  write_text(planted, "planted");
  char share_aside[600];
  at(share_aside, sizeof share_aside, base, "share-aside");
  rename(share, share_aside);
  check("the ancestor can be swapped for a link", link_to(private_dir, share));
  char swapped_id[FSA_ID_CAP];
  memset(swapped_id, 0, sizeof swapped_id);
  int swapped = fsa_open_dir(path, NULL, swapped_id, sizeof swapped_id);
  check("an ancestor replaced by a link still opens a real folder at the last name", swapped == FSA_OK);
  check("but it is a different folder, so the identity refuses it", strcmp(swapped_id, ancestor_id) != 0);
  unlink(share);
  rename(share_aside, share);

  // The operations relative to the folder: create, read back, replace with the mode kept, and
  // refuse a replace through a link.
  char made_id[FSA_ID_CAP];
  int made_fd = -1;
  check("a missing file is made exclusively", fsa_create(fd, "made.txt", &made_fd, made_id, sizeof made_id) == FSA_OK);
  fsa_close(made_fd);
  read_len = 0;
  check("a made file reads empty", fsa_read(fd, "made.txt", made_id, read_cb) == FSA_OK && read_len == 0);

  char text[64];
  chmod(file, 0600);
  // The file was replaced above, so the handle's identity is taken again for this write: it is
  // the entry the replace may overwrite.
  check("the file's identity is read again", fsa_stat_entry(fd, "mine.txt", &kind, mine_id, sizeof mine_id,
        NULL, NULL) == FSA_OK && kind == 'f');
  check("a replace writes the bytes", fsa_write(fd, "mine.txt", ".native-writable-test", mine_id,
        (const uint8_t *)"replaced", 8) == FSA_OK);
  check("and the file on disk holds them", read_text(file, text, sizeof text) == 8 && strcmp(text, "replaced") == 0);
  struct stat info;
  check("a replace keeps the file's mode", stat(file, &info) == 0 && (info.st_mode & 0777) == 0600);
  check("a replace leaves no sibling behind", access(at(path, sizeof path, picked, ".native-writable-test"), F_OK) != 0);

  char made_path[600];
  at(made_path, sizeof made_path, picked, "made.txt");
  check("the made file can be swapped for a link", link_to(victim, made_path));
  check("a replace of a file now a link is refused",
        fsa_write(fd, "made.txt", ".native-writable-test2", made_id, (const uint8_t *)"through", 7) == FSA_CHANGED);
  check("and the link's target keeps its bytes", read_text(victim, text, sizeof text) == 6 && strcmp(text, "secret") == 0);
  unlink(made_path);

  // Folders: made once, and removed only when empty unless the call says recursive.
  check("a folder is made", fsa_mkdir(fd, "newdir") == FSA_OK);
  check("and making it again is an invalid modification", fsa_mkdir(fd, "newdir") == FSA_EXISTS);
  check("an empty folder is removed", fsa_remove(fd, "newdir", 0) == FSA_OK);
  check("a full folder is not removed without the flag", fsa_remove(fd, "sub", 0) == FSA_EXISTS);
  at(path, sizeof path, sub_path, "inner.txt");
  check("and is with it", fsa_remove(fd, "sub", 1) == FSA_OK && access(sub_path, F_OK) != 0);

  fsa_close(fd);
  return failed == 0 ? 0 : 1;
}

#endif
