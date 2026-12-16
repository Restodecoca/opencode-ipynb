#define _GNU_SOURCE
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include <node_api.h>
#include <errno.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <wchar.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#ifndef _WIN32
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#endif

#ifdef __linux__
#include <sys/syscall.h>
#endif

#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <io.h>
#endif

#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif
#ifndef O_NOFOLLOW
#define O_NOFOLLOW 0
#endif
#ifndef O_NONBLOCK
#define O_NONBLOCK 0
#endif
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif
#ifdef __APPLE__
#include <stdio.h>
#endif

#ifdef _WIN32
static const char *win_error_code(DWORD err) {
  switch (err) {
    case ERROR_FILE_NOT_FOUND:
    case ERROR_PATH_NOT_FOUND:
      return "ENOENT";
    case ERROR_ACCESS_DENIED:
    case ERROR_WRITE_PROTECT:
      return "EACCES";
    case ERROR_SHARING_VIOLATION:
    case ERROR_LOCK_VIOLATION:
      return "EBUSY";
    case ERROR_FILE_EXISTS:
    case ERROR_ALREADY_EXISTS:
      return "EEXIST";
    case ERROR_NOT_SAME_DEVICE:
      return "EXDEV";
    case ERROR_DIR_NOT_EMPTY:
      return "ENOTEMPTY";
    case ERROR_DIRECTORY:
      return "ENOTDIR";
    case ERROR_TOO_MANY_OPEN_FILES:
      return "EMFILE";
    case ERROR_FILE_TOO_LARGE:
      return "EFBIG";
    case ERROR_DISK_FULL:
    case ERROR_HANDLE_DISK_FULL:
      return "ENOSPC";
    case ERROR_FILENAME_EXCED_RANGE:
      return "ENAMETOOLONG";
    case ERROR_NOT_ENOUGH_MEMORY:
      return "ENOMEM";
    case ERROR_INVALID_NAME:
    case ERROR_INVALID_PARAMETER:
    case ERROR_INVALID_HANDLE:
      return "EINVAL";
    case ERROR_NOT_SUPPORTED:
    case ERROR_CALL_NOT_IMPLEMENTED:
      return "ENOSYS";
    default:
      return "EIO";
  }
}

static void throw_errno(napi_env env, int err) {
  const char *code = win_error_code((DWORD)err);
  char message[256];
  snprintf(message, sizeof(message), "%s: Windows error %lu", code, (unsigned long)(DWORD)err);
  napi_value code_value;
  napi_value message_value;
  napi_value error;
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value);
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &message_value);
  napi_create_error(env, code_value, message_value, &error);
  napi_set_named_property(env, error, "code", code_value);
  napi_throw(env, error);
}
#else
static const char *errno_code(int err) {
  switch (err) {
    case EEXIST: return "EEXIST";
    case ENOENT: return "ENOENT";
    case EACCES: return "EACCES";
    case EPERM: return "EPERM";
    case EINVAL: return "EINVAL";
    case ENOSYS: return "ENOSYS";
    case ELOOP: return "ELOOP";
    case EXDEV: return "EXDEV";
    case EISDIR: return "EISDIR";
    case ENOTDIR: return "ENOTDIR";
    case EIO: return "EIO";
    case ENOTEMPTY: return "ENOTEMPTY";
    case EROFS: return "EROFS";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case ENOSPC: return "ENOSPC";
    case EMFILE: return "EMFILE";
    case ENFILE: return "ENFILE";
    case EBUSY: return "EBUSY";
    case EMLINK: return "EMLINK";
    case EFBIG: return "EFBIG";
    case EAGAIN: return "EAGAIN";
#if defined(EWOULDBLOCK) && EWOULDBLOCK != EAGAIN
    case EWOULDBLOCK: return "EAGAIN";
#endif
#ifdef ENOTSUP
    case ENOTSUP: return "ENOTSUP";
#endif
    default: return "EIO";
  }
}

static void throw_errno(napi_env env, int err) {
  const char *code = errno_code(err);
  char message[256];
  snprintf(message, sizeof(message), "%s: %s", code, strerror(err));
  napi_value code_value;
  napi_value message_value;
  napi_value error;
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value);
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &message_value);
  napi_create_error(env, code_value, message_value, &error);
  napi_set_named_property(env, error, "code", code_value);
  napi_throw(env, error);
}
#endif

static int get_handle(napi_env env, napi_value value, intptr_t *out) {
  bool lossless = false;
  int64_t raw = 0;
  if (napi_get_value_bigint_int64(env, value, &raw, &lossless) != napi_ok) {
    napi_throw_type_error(env, NULL, "handle must be a bigint");
    return 0;
  }
  if (!lossless || (int64_t)(intptr_t)raw != raw) {
    napi_throw_range_error(env, NULL, "handle does not fit this platform");
    return 0;
  }
  *out = (intptr_t)raw;
  return 1;
}

static int get_uint32(napi_env env, napi_value value, uint32_t *out) {
  double raw = 0;
  if (napi_get_value_double(env, value, &raw) != napi_ok) return 0;
  if (!(raw >= 0.0 && raw <= 4294967295.0)) return 0;
  uint32_t converted = (uint32_t)raw;
  if ((double)converted != raw) return 0;
  *out = converted;
  return 1;
}

static napi_value make_handle(napi_env env, intptr_t handle) {
  napi_value value;
  napi_create_bigint_int64(env, (int64_t)handle, &value);
  return value;
}

static napi_value js_throw(napi_env env, const char *code, const char *message) {
  napi_value code_value;
  napi_value message_value;
  napi_value error;
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value);
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &message_value);
  napi_create_error(env, code_value, message_value, &error);
  napi_set_named_property(env, error, "code", code_value);
  napi_throw(env, error);
  return NULL;
}

static int get_string(napi_env env, napi_value value, char **out) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) {
    napi_throw_type_error(env, NULL, "path must be a string");
    return 0;
  }
  char *buffer = (char *)malloc(length + 1);
  if (buffer == NULL) {
    napi_throw_error(env, NULL, "out of memory");
    return 0;
  }
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, buffer, length + 1, &copied) != napi_ok) {
    free(buffer);
    napi_throw_type_error(env, NULL, "path must be a string");
    return 0;
  }
  if (copied != length || memchr(buffer, '\0', copied) != NULL) {
    free(buffer);
    js_throw(env, "EINVAL", "strings must not contain NUL bytes");
    return 0;
  }
  buffer[copied] = '\0';
  *out = buffer;
  return 1;
}

static void set_stat_property(napi_env env, napi_value object, const char *name, double value) {
  napi_value number;
  napi_create_double(env, value, &number);
  napi_set_named_property(env, object, name, number);
}

static void set_bigint_property(napi_env env, napi_value object, const char *name, uint64_t value) {
  napi_value bigint;
  if (napi_create_bigint_uint64(env, value, &bigint) == napi_ok) {
    napi_set_named_property(env, object, name, bigint);
  }
}

static void set_bool_property(napi_env env, napi_value object, const char *name, bool value) {
  napi_value boolean;
  napi_get_boolean(env, value, &boolean);
  napi_set_named_property(env, object, name, boolean);
}

static int safe_component(const char *name) {
  if (name == NULL || name[0] == '\0') return 0;
  if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
  if (strchr(name, '/') != NULL) return 0;
#ifdef _WIN32
  if (strchr(name, '\\') != NULL || strchr(name, ':') != NULL) return 0;
#endif
  return 1;
}

#ifndef _WIN32

static int open_root_dir_impl(const char *path) {
  size_t len = strlen(path);
  if (len == 0) {
    errno = EINVAL;
    return -1;
  }
  if (len > 1) {
    if (path[len - 1] == '/') {
      errno = ELOOP;
      return -1;
    }
    if (len >= 2 && strcmp(path + len - 2, "/.") == 0) {
      errno = ELOOP;
      return -1;
    }
    if (len >= 3 && strcmp(path + len - 3, "/..") == 0) {
      errno = ELOOP;
      return -1;
    }
  }
  return open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
}

static napi_value js_open_root_dir(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "openDir requires a path");
  char *path = NULL;
  if (!get_string(env, argv[0], &path)) return NULL;
  int fd = open_root_dir_impl(path);
  int open_err = errno;
  free(path);
  if (fd < 0) {
    throw_errno(env, open_err);
    return NULL;
  }
  return make_handle(env, (intptr_t)fd);
}

static napi_value js_open_dir_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openDirAt requires handle and path");
  intptr_t root = 0;
  if (!get_handle(env, argv[0], &root)) return NULL;
  char *relative = NULL;
  if (!get_string(env, argv[1], &relative)) return NULL;
  bool create = false;
  if (argc >= 3) {
    bool parsed_create = false;
    if (napi_get_value_bool(env, argv[2], &parsed_create) != napi_ok) {
      free(relative);
      return js_throw(env, "EINVAL", "openDirAt create must be a boolean");
    }
    create = parsed_create;
  }
  uint32_t mode = 0755;
  if (argc >= 4 && !get_uint32(env, argv[3], &mode)) {
    free(relative);
    return js_throw(env, "EINVAL", "openDirAt mode must be a non-negative integer");
  }
  mode &= 0777u;
#ifdef F_DUPFD_CLOEXEC
  int current = fcntl((int)root, F_DUPFD_CLOEXEC, 0);
#else
  int current = dup((int)root);
  if (current >= 0) fcntl(current, F_SETFD, FD_CLOEXEC);
#endif
  if (current < 0) {
    int err = errno;
    free(relative);
    throw_errno(env, err);
    return NULL;
  }
  if (relative[0] == '\0' || strcmp(relative, ".") == 0) {
    free(relative);
    return make_handle(env, (intptr_t)current);
  }
  char *cursor = relative;
  while (*cursor != '\0') {
    while (*cursor == '/') cursor++;
    if (*cursor == '\0') break;
    char *end = strchr(cursor, '/');
    size_t len = end == NULL ? strlen(cursor) : (size_t)(end - cursor);
    if (len == 0) {
      cursor = end + 1;
      continue;
    }
    if (len == 2 && cursor[0] == '.' && cursor[1] == '.') {
      close(current);
      free(relative);
      return js_throw(env, "EINVAL", "directory path may not contain ..");
    }
    char component[4096];
    if (len >= sizeof(component)) {
      close(current);
      free(relative);
      return js_throw(env, "EINVAL", "directory component too long");
    }
    memcpy(component, cursor, len);
    component[len] = '\0';
    int next = openat(current, component,
                      O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (next < 0 && errno == ENOENT && create) {
      if (mkdirat(current, component, mode) < 0 && errno != EEXIST) {
        int err = errno;
        close(current);
        free(relative);
        throw_errno(env, err);
        return NULL;
      }
      next = openat(current, component,
                    O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    }
    if (next < 0) {
      int err = errno;
      close(current);
      free(relative);
      throw_errno(env, err);
      return NULL;
    }
    close(current);
    current = next;
    if (end == NULL) break;
    cursor = end + 1;
  }
  free(relative);
  return make_handle(env, (intptr_t)current);
}

static napi_value js_open_temp(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openTemp requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  int mode = 0600;
  if (argc >= 3) {
    uint32_t parsed = 0;
    if (!get_uint32(env, argv[2], &parsed)) {
      free(name);
      return js_throw(env, "EINVAL", "openTemp mode must be a non-negative integer");
    }
    mode = (int)(parsed & 0777u);
  }
  int fd = openat((int)dir, name,
                  O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
  int open_err = errno;
  free(name);
  if (fd < 0) {
    throw_errno(env, open_err);
    return NULL;
  }
  return make_handle(env, (intptr_t)fd);
}

static napi_value js_open_existing_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openExistingAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  int fd = openat((int)dir, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  int open_err = errno;
  free(name);
  if (fd < 0) {
    throw_errno(env, open_err);
    return NULL;
  }
  return make_handle(env, (intptr_t)fd);
}

static napi_value js_close_handle(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "closeHandle requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  int rc = close((int)handle);
  if (rc < 0 && errno != EBADF) {
    throw_errno(env, errno);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_write_all(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "writeAll requires handle and buffer");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  void *data = NULL;
  size_t length = 0;
  if (napi_get_buffer_info(env, argv[1], &data, &length) != napi_ok) {
    return js_throw(env, "EINVAL", "writeAll requires a Buffer");
  }
  size_t offset = 0;
  while (offset < length) {
    ssize_t written = write((int)handle, (const char *)data + offset, length - offset);
    if (written < 0) {
      if (errno == EINTR) continue;
      throw_errno(env, errno);
      return NULL;
    }
    if (written == 0) {
      return js_throw(env, "EIO", "write made no progress");
    }
    offset += (size_t)written;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_read_all(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "readAll requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  uint32_t max_bytes = 0xFFFFFFFFu;
  if (argc >= 2 && !get_uint32(env, argv[1], &max_bytes)) {
    return js_throw(env, "EINVAL", "maxBytes must be a non-negative integer");
  }
  struct stat st;
  if (fstat((int)handle, &st) < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  if (st.st_size < 0) {
    return js_throw(env, "EIO", "negative file size");
  }
  if (!S_ISREG(st.st_mode)) {
    return js_throw(env, "EINVAL", "readAll requires a regular file");
  }
  if (st.st_nlink > 1) {
    return js_throw(env, "EMLINK", "refusing to read a file with multiple hard links");
  }
  uint64_t raw_size = (uint64_t)st.st_size;
  if (raw_size > (uint64_t)max_bytes) {
    return js_throw(env, "EFBIG", "file exceeds the read limit");
  }
  if (raw_size >= ((uint64_t)(size_t)-1)) {
    return js_throw(env, "ENOMEM", "file is too large to read");
  }
  size_t size = (size_t)raw_size;
  size_t capacity = size + 1;
  char *scratch = (char *)malloc(capacity);
  if (scratch == NULL) {
    return js_throw(env, "ENOMEM", "could not allocate buffer");
  }
  if (lseek((int)handle, 0, SEEK_SET) < 0) {
    int err = errno;
    free(scratch);
    throw_errno(env, err);
    return NULL;
  }
  size_t offset = 0;
  while (offset < capacity) {
    ssize_t count = read((int)handle, scratch + offset, capacity - offset);
    if (count < 0) {
      if (errno == EINTR) continue;
      int err = errno;
      free(scratch);
      throw_errno(env, err);
      return NULL;
    }
    if (count == 0) break;
    offset += (size_t)count;
  }
  if (offset > size) {
    free(scratch);
    return js_throw(env, "EIO", "file changed while being read");
  }
  void *buffer = NULL;
  napi_value result;
  if (napi_create_buffer(env, offset, &buffer, &result) != napi_ok) {
    free(scratch);
    return js_throw(env, "ENOMEM", "could not allocate buffer");
  }
  if (offset > 0) memcpy(buffer, scratch, offset);
  free(scratch);
  return result;
}

static napi_value js_fsync_fd(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "fsyncFd requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  int rc;
  do {
    rc = fsync((int)handle);
  } while (rc < 0 && errno == EINTR);
  if (rc < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_fchmod_fd(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "fchmodFd requires a handle and mode");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  int32_t mode = 0;
  if (napi_get_value_int32(env, argv[1], &mode) != napi_ok) {
    return js_throw(env, "EINVAL", "mode must be a number");
  }
  if (fchmod((int)handle, (mode_t)mode) < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value make_stat_object(napi_env env, const struct stat *info) {
  napi_value object;
  napi_create_object(env, &object);
  set_stat_property(env, object, "dev", (double)info->st_dev);
  set_stat_property(env, object, "ino", (double)info->st_ino);
  set_bigint_property(env, object, "devBig", (uint64_t)info->st_dev);
  set_bigint_property(env, object, "inoBig", (uint64_t)info->st_ino);
  set_stat_property(env, object, "size", (double)info->st_size);
  set_stat_property(env, object, "nlink", (double)info->st_nlink);
  set_stat_property(env, object, "mode", (double)info->st_mode);
  set_stat_property(env, object, "uid", (double)info->st_uid);
  set_stat_property(env, object, "mtimeMs", (double)info->st_mtime * 1000.0);
  set_bool_property(env, object, "isFile", S_ISREG(info->st_mode));
  set_bool_property(env, object, "isDirectory", S_ISDIR(info->st_mode));
  set_bool_property(env, object, "isSymbolicLink", S_ISLNK(info->st_mode));
  return object;
}

static napi_value js_fstat_fd(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "fstatFd requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  struct stat st;
  if (fstat((int)handle, &st) < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  return make_stat_object(env, &st);
}

static napi_value js_stat_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "statAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  struct stat st;
  int rc = fstatat((int)dir, name, &st, AT_SYMLINK_NOFOLLOW);
  int stat_err = errno;
  free(name);
  if (rc < 0) {
    throw_errno(env, stat_err);
    return NULL;
  }
  return make_stat_object(env, &st);
}

static napi_value js_rename_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) return js_throw(env, "EINVAL", "renameAt requires handle, old and new names");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *old_name = NULL;
  char *new_name = NULL;
  if (!get_string(env, argv[1], &old_name)) return NULL;
  if (!get_string(env, argv[2], &new_name)) {
    free(old_name);
    return NULL;
  }
  if (!safe_component(old_name) || !safe_component(new_name)) {
    free(old_name);
    free(new_name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  bool replace = false;
  if (argc >= 4) {
    bool parsed_replace = false;
    if (napi_get_value_bool(env, argv[3], &parsed_replace) != napi_ok) {
      free(old_name);
      free(new_name);
      return js_throw(env, "EINVAL", "renameAt replace must be a boolean");
    }
    replace = parsed_replace;
  }
  int rc;
#ifdef __linux__
  rc = (int)syscall(SYS_renameat2, (int)dir, old_name, (int)dir, new_name,
                    replace ? 0u : (unsigned int)RENAME_NOREPLACE);
#elif defined(__APPLE__)
  if (replace) {
    rc = renameat((int)dir, old_name, (int)dir, new_name);
  } else {
    rc = renameatx_np((int)dir, old_name, (int)dir, new_name,
                      RENAME_EXCL | RENAME_NOFOLLOW_ANY);
  }
#else
  if (replace) {
    rc = renameat((int)dir, old_name, (int)dir, new_name);
  } else {
    rc = -1;
    errno = ENOSYS;
  }
#endif
  int err = errno;
  free(old_name);
  free(new_name);
  if (rc < 0) {
    throw_errno(env, err);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_unlink_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "unlinkAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  int rc = unlinkat((int)dir, name, 0);
  int err = errno;
  free(name);
  if (rc < 0 && err != ENOENT) {
    throw_errno(env, err);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_list_dir(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "listDir requires a handle");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  int fd = openat((int)dir, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  DIR *stream = fdopendir(fd);
  if (stream == NULL) {
    int err = errno;
    close(fd);
    throw_errno(env, err);
    return NULL;
  }
  napi_value array;
  napi_create_array(env, &array);
  uint32_t count = 0;
  int read_error = 0;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(stream);
    if (entry == NULL) {
      read_error = errno;
      break;
    }
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) {
      continue;
    }
    napi_value name;
    napi_create_string_utf8(env, entry->d_name, NAPI_AUTO_LENGTH, &name);
    napi_set_element(env, array, count, name);
    count += 1;
  }
  closedir(stream);
  if (read_error != 0) {
    throw_errno(env, read_error);
    return NULL;
  }
  return array;
}

static napi_value js_remove_dir_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "removeDirAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  int rc = unlinkat((int)dir, name, AT_REMOVEDIR);
  int err = errno;
  free(name);
  if (rc < 0 && err != ENOENT) {
    throw_errno(env, err);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_dir_path(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "dirPath requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  char path_buffer[PATH_MAX];
#ifdef __linux__
  char link_path[64];
  snprintf(link_path, sizeof(link_path), "/proc/self/fd/%d", (int)handle);
  ssize_t length = readlink(link_path, path_buffer, sizeof(path_buffer) - 1);
  if (length < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  if ((size_t)length >= sizeof(path_buffer) - 1) {
    return js_throw(env, "ENAMETOOLONG", "directory path is too long");
  }
  path_buffer[length] = '\0';
#elif defined(__APPLE__)
  if (fcntl((int)handle, F_GETPATH, path_buffer) < 0) {
    throw_errno(env, errno);
    return NULL;
  }
#else
  return js_throw(env, "ENOSYS", "dirPath is not supported on this platform");
#endif
  napi_value result;
  napi_create_string_utf8(env, path_buffer, NAPI_AUTO_LENGTH, &result);
  return result;
}

static napi_value js_create_job_object(napi_env env, napi_callback_info info) {
  (void)info;
  return js_throw(env, "ENOSYS", "createJobObject is only supported on Windows");
}

static napi_value js_open_job_object(napi_env env, napi_callback_info info) {
  (void)info;
  return js_throw(env, "ENOSYS", "openJobObject is only supported on Windows");
}

static napi_value js_assign_process_to_job_object(napi_env env, napi_callback_info info) {
  (void)info;
  return js_throw(env, "ENOSYS", "assignProcessToJobObject is only supported on Windows");
}

static napi_value js_terminate_job_object(napi_env env, napi_callback_info info) {
  (void)info;
  return js_throw(env, "ENOSYS", "terminateJobObject is only supported on Windows");
}

static napi_value js_close_job_object(napi_env env, napi_callback_info info) {
  (void)info;
  return js_throw(env, "ENOSYS", "closeJobObject is only supported on Windows");
}

#else

static wchar_t *utf8_to_wide(const char *text) {
  int needed = MultiByteToWideChar(CP_UTF8, 0, text, -1, NULL, 0);
  if (needed <= 0) return NULL;
  wchar_t *wide = (wchar_t *)malloc((size_t)needed * sizeof(wchar_t));
  if (wide == NULL) return NULL;
  MultiByteToWideChar(CP_UTF8, 0, text, -1, wide, needed);
  return wide;
}

#include <winternl.h>

#ifndef OBJ_CASE_INSENSITIVE
#define OBJ_CASE_INSENSITIVE 0x00000040u
#endif
#ifndef FILE_DIRECTORY_FILE
#define FILE_DIRECTORY_FILE 0x00000001u
#endif
#ifndef FILE_NON_DIRECTORY_FILE
#define FILE_NON_DIRECTORY_FILE 0x00000040u
#endif
#ifndef FILE_SYNCHRONOUS_IO_NONALERT
#define FILE_SYNCHRONOUS_IO_NONALERT 0x00000020u
#endif
#ifndef FILE_OPEN_REPARSE_POINT
#define FILE_OPEN_REPARSE_POINT 0x00200000u
#endif
#ifndef FILE_TRAVERSE
#define FILE_TRAVERSE 0x00000020u
#endif
#ifndef FILE_OPEN
#define FILE_OPEN 0x00000001u
#endif
#ifndef FILE_CREATE
#define FILE_CREATE 0x00000002u
#endif
#ifndef FILE_OPEN_FOR_BACKUP_INTENT
#define FILE_OPEN_FOR_BACKUP_INTENT 0x00004000u
#endif

#define WIN_STATUS_OBJECT_NAME_INVALID ((NTSTATUS)0xC0000033L)
#define WIN_STATUS_OBJECT_NAME_NOT_FOUND ((NTSTATUS)0xC0000034L)
#define WIN_STATUS_OBJECT_NAME_COLLISION ((NTSTATUS)0xC0000035L)
#define WIN_STATUS_OBJECT_PATH_NOT_FOUND ((NTSTATUS)0xC000003AL)
#define WIN_STATUS_OBJECT_PATH_SYNTAX_BAD ((NTSTATUS)0xC000003BL)
#define WIN_STATUS_ACCESS_DENIED ((NTSTATUS)0xC0000022L)
#define WIN_STATUS_SHARING_VIOLATION ((NTSTATUS)0xC0000043L)
#define WIN_STATUS_DELETE_PENDING ((NTSTATUS)0xC0000056L)
#define WIN_STATUS_NOT_IMPLEMENTED ((NTSTATUS)0xC0000002L)
#define WIN_STATUS_INVALID_PARAMETER ((NTSTATUS)0xC000000DL)
#define WIN_STATUS_FILE_IS_A_DIRECTORY ((NTSTATUS)0xC00000BAL)
#define WIN_STATUS_NOT_SUPPORTED ((NTSTATUS)0xC00000BBL)
#define WIN_STATUS_DIRECTORY_NOT_EMPTY ((NTSTATUS)0xC0000101L)
#define WIN_STATUS_NOT_A_DIRECTORY ((NTSTATUS)0xC0000103L)
#define WIN_STATUS_CANNOT_DELETE ((NTSTATUS)0xC0000121L)
#define WIN_STATUS_MEDIA_WRITE_PROTECTED ((NTSTATUS)0xC00000A2L)
#define WIN_STATUS_QUOTA_EXCEEDED ((NTSTATUS)0xC0000044L)
#define WIN_STATUS_DISK_FULL ((NTSTATUS)0xC000007FL)
#define WIN_STATUS_INSUFFICIENT_RESOURCES ((NTSTATUS)0xC000009AL)
#define WIN_STATUS_NAME_TOO_LONG ((NTSTATUS)0xC0000106L)
#define WIN_STATUS_TOO_MANY_OPENED_FILES ((NTSTATUS)0xC000011FL)
#define WIN_STATUS_FILE_TOO_LARGE ((NTSTATUS)0xC0000904L)
#define WIN_STATUS_BUFFER_OVERFLOW ((NTSTATUS)0x80000005L)
#define WIN_STATUS_NO_MORE_FILES ((NTSTATUS)0x80000006L)
#define WIN_FILE_DIRECTORY_INFORMATION_CLASS 1UL

#define WIN_DIR_ACCESS (FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
#define WIN_DIR_OPTIONS (FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT)
#define WIN_FILE_OPTIONS (FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT)
#define WIN_SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)

typedef NTSTATUS (NTAPI *win_nt_create_file_fn)(
  PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
  LARGE_INTEGER *, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
typedef NTSTATUS (NTAPI *win_nt_set_information_file_fn)(
  HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
typedef NTSTATUS (NTAPI *win_nt_query_directory_file_fn)(
  HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG,
  BOOLEAN, PUNICODE_STRING, BOOLEAN);

typedef struct _WIN_FILE_DIRECTORY_INFORMATION {
  ULONG NextEntryOffset;
  ULONG FileIndex;
  LARGE_INTEGER CreationTime;
  LARGE_INTEGER LastAccessTime;
  LARGE_INTEGER LastWriteTime;
  LARGE_INTEGER ChangeTime;
  LARGE_INTEGER EndOfFile;
  LARGE_INTEGER AllocationSize;
  ULONG FileAttributes;
  ULONG FileNameLength;
  WCHAR FileName[1];
} WIN_FILE_DIRECTORY_INFORMATION;

typedef struct _WIN_FILE_RENAME_INFO {
  BOOLEAN ReplaceIfExists;
  HANDLE RootDirectory;
  ULONG FileNameLength;
  WCHAR FileName[1];
} WIN_FILE_RENAME_INFO;

typedef struct _WIN_FILE_DISPOSITION_INFO {
  BOOLEAN DeleteFile;
} WIN_FILE_DISPOSITION_INFO;

#define WIN_FILE_RENAME_INFORMATION_CLASS 10UL
#define WIN_FILE_DISPOSITION_INFORMATION_CLASS 13UL

static win_nt_create_file_fn win_nt_create_file = NULL;
static win_nt_set_information_file_fn win_nt_set_information_file = NULL;
static win_nt_query_directory_file_fn win_nt_query_directory_file = NULL;

static int win_load_ntdll(void) {
  if (win_nt_create_file != NULL && win_nt_set_information_file != NULL &&
      win_nt_query_directory_file != NULL) {
    return 1;
  }
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == NULL) return 0;
  union {
    FARPROC proc;
    win_nt_create_file_fn fn;
  } create_proc;
  union {
    FARPROC proc;
    win_nt_set_information_file_fn fn;
  } set_proc;
  union {
    FARPROC proc;
    win_nt_query_directory_file_fn fn;
  } query_proc;
  create_proc.proc = GetProcAddress(ntdll, "NtCreateFile");
  set_proc.proc = GetProcAddress(ntdll, "NtSetInformationFile");
  query_proc.proc = GetProcAddress(ntdll, "NtQueryDirectoryFile");
  if (create_proc.proc == NULL || set_proc.proc == NULL || query_proc.proc == NULL) {
    return 0;
  }
  win_nt_create_file = create_proc.fn;
  win_nt_set_information_file = set_proc.fn;
  win_nt_query_directory_file = query_proc.fn;
  return 1;
}

static int win_nt_failed(NTSTATUS status) {
  return status < 0;
}

static const char *win_ntstatus_code(NTSTATUS status) {
  switch ((ULONG)status) {
    case 0xC0000033UL:
    case 0xC000003BUL:
    case 0xC000000DUL:
      return "EINVAL";
    case 0xC0000034UL:
    case 0xC000003AUL:
      return "ENOENT";
    case 0xC0000035UL:
      return "EEXIST";
    case 0xC0000022UL:
    case 0xC00000A2UL:
    case 0xC0000061UL:
    case 0xC0000121UL:
      return "EACCES";
    case 0xC0000043UL:
    case 0xC0000056UL:
      return "EBUSY";
    case 0xC00000BAUL:
      return "EISDIR";
    case 0xC0000101UL:
      return "ENOTEMPTY";
    case 0xC0000103UL:
      return "ENOTDIR";
    case 0xC0000106UL:
      return "ENAMETOOLONG";
    case 0xC0000044UL:
    case 0xC000007FUL:
      return "ENOSPC";
    case 0xC000009AUL:
      return "ENOMEM";
    case 0xC000011FUL:
      return "EMFILE";
    case 0xC0000904UL:
      return "EFBIG";
    case 0xC0000002UL:
    case 0xC00000BBUL:
      return "ENOSYS";
    default:
      return "EIO";
  }
}

static void throw_ntstatus(napi_env env, NTSTATUS status) {
  const char *code = win_ntstatus_code(status);
  char message[160];
  snprintf(message, sizeof(message), "%s: Windows NTSTATUS 0x%08lX",
           code, (unsigned long)(ULONG)status);
  (void)js_throw(env, code, message);
}

static NTSTATUS win_open_relative(
  const wchar_t *name,
  HANDLE root,
  ACCESS_MASK access,
  ULONG share,
  ULONG disposition,
  ULONG options,
  HANDLE *out
) {
  if (!win_load_ntdll()) return WIN_STATUS_NOT_IMPLEMENTED;
  size_t length = wcslen(name);
  if (length == 0) return WIN_STATUS_OBJECT_NAME_INVALID;
  if (length > 255) return WIN_STATUS_NAME_TOO_LONG;
  UNICODE_STRING unicode;
  memset(&unicode, 0, sizeof(unicode));
  unicode.Buffer = (PWSTR)name;
  unicode.Length = (USHORT)(length * sizeof(wchar_t));
  unicode.MaximumLength = (USHORT)((length + 1) * sizeof(wchar_t));
  OBJECT_ATTRIBUTES attributes;
  memset(&attributes, 0, sizeof(attributes));
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = root;
  attributes.ObjectName = &unicode;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK io_status;
  memset(&io_status, 0, sizeof(io_status));
  LARGE_INTEGER allocation;
  allocation.QuadPart = 0;
  *out = NULL;
  return win_nt_create_file(
    out, access, &attributes, &io_status, &allocation,
    FILE_ATTRIBUTE_NORMAL, share, disposition, options, NULL, 0);
}

static int win_query_handle(HANDLE handle, BY_HANDLE_FILE_INFORMATION *info, DWORD *err_out) {
  if (!GetFileInformationByHandle(handle, info)) {
    if (err_out != NULL) *err_out = GetLastError();
    return 0;
  }
  return 1;
}

static int win_get_path(HANDLE handle, wchar_t *buffer, size_t count, DWORD *err_out) {
  DWORD length = GetFinalPathNameByHandleW(handle, buffer, (DWORD)count,
                                           FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length == 0) {
    if (err_out != NULL) *err_out = GetLastError();
    return 0;
  }
  if (length >= count) {
    if (err_out != NULL) *err_out = ERROR_INSUFFICIENT_BUFFER;
    return 0;
  }
  return 1;
}

static int win_normalize_relative(wchar_t *path) {
  size_t len = wcslen(path);
  if (len == 0) return 1;
  if (path[0] == L'\\' || path[0] == L'/') return 0;
  for (size_t i = 0; i < len; i++) {
    if (path[i] == L':') return 0;
    if (path[i] == L'/') path[i] = L'\\';
  }
  size_t start = 0;
  for (;;) {
    size_t end = start;
    while (end < len && path[end] != L'\\') end++;
    size_t segment = end - start;
    if (segment == 0) return 0;
    if (segment == 1 && path[start] == L'.') return 0;
    if (segment == 2 && path[start] == L'.' && path[start + 1] == L'.') return 0;
    if (end == len) break;
    start = end + 1;
  }
  return 1;
}

static napi_value js_open_root_dir(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "openDir requires a path");
  char *path = NULL;
  if (!get_string(env, argv[0], &path)) return NULL;
  wchar_t *wide = utf8_to_wide(path);
  free(path);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  HANDLE handle = CreateFileW(wide, WIN_DIR_ACCESS, WIN_SHARE_ALL,
                              NULL, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                              NULL);
  DWORD err = GetLastError();
  free(wide);
  if (handle == INVALID_HANDLE_VALUE) {
    throw_errno(env, (int)err);
    return NULL;
  }
  BY_HANDLE_FILE_INFORMATION file_info;
  if (!win_query_handle(handle, &file_info, &err)) {
    CloseHandle(handle);
    throw_errno(env, (int)err);
    return NULL;
  }
  if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
    CloseHandle(handle);
    return js_throw(env, "ENOTDIR", "openDir requires a directory");
  }
  if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    CloseHandle(handle);
    return js_throw(env, "ELOOP", "openDir requires a real directory");
  }
  return make_handle(env, (intptr_t)handle);
}
static napi_value js_open_dir_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openDirAt requires handle and path");
  intptr_t root = 0;
  if (!get_handle(env, argv[0], &root)) return NULL;
  char *relative = NULL;
  if (!get_string(env, argv[1], &relative)) return NULL;
  bool create = false;
  if (argc >= 3) {
    bool parsed_create = false;
    if (napi_get_value_bool(env, argv[2], &parsed_create) != napi_ok) {
      free(relative);
      return js_throw(env, "EINVAL", "openDirAt create must be a boolean");
    }
    create = parsed_create;
  }
  uint32_t mode = 0755;
  if (argc >= 4 && !get_uint32(env, argv[3], &mode)) {
    free(relative);
    return js_throw(env, "EINVAL", "openDirAt mode must be a non-negative integer");
  }
  (void)mode;
  wchar_t *relative_wide = utf8_to_wide(relative);
  free(relative);
  if (relative_wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  if (wcscmp(relative_wide, L".") == 0) relative_wide[0] = L'\0';
  if (!win_normalize_relative(relative_wide)) {
    free(relative_wide);
    return js_throw(env, "EINVAL", "invalid relative directory path");
  }
  HANDLE current = NULL;
  if (!DuplicateHandle(GetCurrentProcess(), (HANDLE)root, GetCurrentProcess(),
                       &current, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
    DWORD err = GetLastError();
    free(relative_wide);
    throw_errno(env, (int)err);
    return NULL;
  }
  if (relative_wide[0] != L'\0') {
    wchar_t *cursor = relative_wide;
    while (*cursor != L'\0') {
      wchar_t *separator = wcschr(cursor, L'\\');
      size_t part_len = separator == NULL ? wcslen(cursor) : (size_t)(separator - cursor);
      wchar_t component[32768];
      if (part_len >= sizeof(component) / sizeof(wchar_t)) {
        CloseHandle(current);
        free(relative_wide);
        return js_throw(env, "EINVAL", "directory component too long");
      }
      memcpy(component, cursor, part_len * sizeof(wchar_t));
      component[part_len] = L'\0';
      HANDLE next = NULL;
      NTSTATUS status = win_open_relative(
        component, current, WIN_DIR_ACCESS, WIN_SHARE_ALL,
        FILE_OPEN, WIN_DIR_OPTIONS, &next);
      if (win_nt_failed(status) && status == WIN_STATUS_OBJECT_NAME_NOT_FOUND && create) {
        status = win_open_relative(
          component, current, WIN_DIR_ACCESS, WIN_SHARE_ALL,
          FILE_CREATE, WIN_DIR_OPTIONS, &next);
        if (status == WIN_STATUS_OBJECT_NAME_COLLISION) {
          status = win_open_relative(
            component, current, WIN_DIR_ACCESS, WIN_SHARE_ALL,
            FILE_OPEN, WIN_DIR_OPTIONS, &next);
        }
      }
      if (win_nt_failed(status)) {
        CloseHandle(current);
        free(relative_wide);
        throw_ntstatus(env, status);
        return NULL;
      }
      CloseHandle(current);
      current = next;
      BY_HANDLE_FILE_INFORMATION file_info;
      DWORD err = 0;
      if (!win_query_handle(current, &file_info, &err)) {
        CloseHandle(current);
        free(relative_wide);
        throw_errno(env, (int)err);
        return NULL;
      }
      if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        CloseHandle(current);
        free(relative_wide);
        return js_throw(env, "ENOTDIR", "target is not a directory");
      }
      if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        CloseHandle(current);
        free(relative_wide);
        return js_throw(env, "ELOOP", "target is not a real directory");
      }
      if (separator == NULL) break;
      cursor = separator + 1;
    }
  }
  free(relative_wide);
  return make_handle(env, (intptr_t)current);
}
static napi_value js_open_temp(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openTemp requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  if (argc >= 3) {
    uint32_t parsed = 0;
    if (!get_uint32(env, argv[2], &parsed)) {
      free(name);
      return js_throw(env, "EINVAL", "openTemp mode must be a non-negative integer");
    }
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  HANDLE handle = NULL;
  NTSTATUS status = win_open_relative(
    wide, (HANDLE)dir, GENERIC_WRITE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, 0,
    FILE_CREATE, WIN_FILE_OPTIONS, &handle);
  free(wide);
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  return make_handle(env, (intptr_t)handle);
}
static napi_value js_open_existing_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openExistingAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  HANDLE handle = NULL;
  NTSTATUS status = win_open_relative(
    wide, (HANDLE)dir, GENERIC_READ | SYNCHRONIZE, WIN_SHARE_ALL,
    FILE_OPEN, WIN_FILE_OPTIONS, &handle);
  free(wide);
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  return make_handle(env, (intptr_t)handle);
}
static napi_value js_close_handle(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "closeHandle requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  CloseHandle((HANDLE)handle);
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_create_job_object(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  wchar_t *job_name = NULL;
  if (argc >= 1) {
    napi_valuetype type;
    if (napi_typeof(env, argv[0], &type) != napi_ok) {
      return js_throw(env, "EINVAL", "job name could not be inspected");
    }
    if (type != napi_undefined && type != napi_null) {
      char *utf8 = NULL;
      if (!get_string(env, argv[0], &utf8)) return NULL;
      if (utf8[0] == '\0') {
        free(utf8);
        return js_throw(env, "EINVAL", "job name must not be empty");
      }
      job_name = utf8_to_wide(utf8);
      free(utf8);
      if (job_name == NULL) {
        return js_throw(env, "ENOMEM", "could not encode the job name");
      }
    }
  }
  HANDLE job = CreateJobObjectW(NULL, job_name);
  DWORD create_err = job == NULL ? GetLastError() : 0;
  free(job_name);
  if (job == NULL) {
    throw_errno(env, (int)create_err);
    return NULL;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  memset(&limits, 0, sizeof(limits));
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                               &limits, (DWORD)sizeof(limits))) {
    DWORD err = GetLastError();
    CloseHandle(job);
    throw_errno(env, (int)err);
    return NULL;
  }
  return make_handle(env, (intptr_t)job);
}

static napi_value js_open_job_object(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "openJobObject requires a name");
  char *utf8 = NULL;
  if (!get_string(env, argv[0], &utf8)) return NULL;
  if (utf8[0] == '\0') {
    free(utf8);
    return js_throw(env, "EINVAL", "job name must not be empty");
  }
  wchar_t *job_name = utf8_to_wide(utf8);
  free(utf8);
  if (job_name == NULL) {
    return js_throw(env, "ENOMEM", "could not encode the job name");
  }
  HANDLE job = OpenJobObjectW(0x001F001F, FALSE, job_name);
  DWORD open_err = job == NULL ? GetLastError() : 0;
  free(job_name);
  if (job == NULL) {
    throw_errno(env, (int)open_err);
    return NULL;
  }
  return make_handle(env, (intptr_t)job);
}

static napi_value js_assign_process_to_job_object(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    return js_throw(env, "EINVAL", "assignProcessToJobObject requires a job handle and pid");
  }
  intptr_t job = 0;
  if (!get_handle(env, argv[0], &job)) return NULL;
  if (job <= 0) return js_throw(env, "EINVAL", "job handle must be positive");
  uint32_t pid = 0;
  if (!get_uint32(env, argv[1], &pid) || pid == 0) {
    return js_throw(env, "EINVAL", "pid must be a positive integer");
  }
  HANDLE process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE, (DWORD)pid);
  if (process == NULL) {
    DWORD err = GetLastError();
    throw_errno(env, (int)err);
    return NULL;
  }
  if (!AssignProcessToJobObject((HANDLE)job, process)) {
    DWORD err = GetLastError();
    CloseHandle(process);
    throw_errno(env, (int)err);
    return NULL;
  }
  CloseHandle(process);
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_terminate_job_object(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "terminateJobObject requires a job handle");
  intptr_t job = 0;
  if (!get_handle(env, argv[0], &job)) return NULL;
  if (job <= 0) return js_throw(env, "EINVAL", "job handle must be positive");
  uint32_t exit_code = 1;
  if (argc >= 2 && !get_uint32(env, argv[1], &exit_code)) {
    return js_throw(env, "EINVAL", "exitCode must be a non-negative integer");
  }
  if (!TerminateJobObject((HANDLE)job, (UINT)exit_code)) {
    DWORD err = GetLastError();
    throw_errno(env, (int)err);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_close_job_object(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "closeJobObject requires a job handle");
  intptr_t job = 0;
  if (!get_handle(env, argv[0], &job)) return NULL;
  if (job <= 0) return js_throw(env, "EINVAL", "job handle must be positive");
  if (!CloseHandle((HANDLE)job)) {
    DWORD err = GetLastError();
    throw_errno(env, (int)err);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_write_all(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "writeAll requires handle and buffer");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  void *data = NULL;
  size_t length = 0;
  if (napi_get_buffer_info(env, argv[1], &data, &length) != napi_ok) {
    return js_throw(env, "EINVAL", "writeAll requires a Buffer");
  }
  size_t offset = 0;
  while (offset < length) {
    DWORD written = 0;
    DWORD chunk = (DWORD)((length - offset) > 0xffffffffu ? 0xffffffffu : (length - offset));
    if (!WriteFile((HANDLE)handle, (const char *)data + offset, chunk, &written, NULL)) {
      throw_errno(env, (int)GetLastError());
      return NULL;
    }
    if (written == 0) {
      return js_throw(env, "EIO", "write made no progress");
    }
    offset += written;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_read_all(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "readAll requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  uint32_t max_bytes = 0xFFFFFFFFu;
  if (argc >= 2 && !get_uint32(env, argv[1], &max_bytes)) {
    return js_throw(env, "EINVAL", "maxBytes must be a non-negative integer");
  }
  if (GetFileType((HANDLE)handle) != FILE_TYPE_DISK) {
    return js_throw(env, "EINVAL", "readAll requires a regular file");
  }
  BY_HANDLE_FILE_INFORMATION file_info;
  if (!GetFileInformationByHandle((HANDLE)handle, &file_info)) {
    throw_errno(env, (int)GetLastError());
    return NULL;
  }
  if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
    return js_throw(env, "EISDIR", "readAll requires a regular file");
  }
  if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    return js_throw(env, "EINVAL", "readAll requires a regular file");
  }
  if (file_info.nNumberOfLinks > 1) {
    return js_throw(env, "EMLINK", "refusing to read a file with multiple hard links");
  }
  LARGE_INTEGER size;
  if (!GetFileSizeEx((HANDLE)handle, &size) || size.QuadPart < 0) {
    throw_errno(env, (int)GetLastError());
    return NULL;
  }
  if ((uint64_t)size.QuadPart > (uint64_t)max_bytes) {
    return js_throw(env, "EFBIG", "file exceeds the read limit");
  }
  if ((uint64_t)size.QuadPart >= ((uint64_t)(size_t)-1)) {
    return js_throw(env, "ENOMEM", "file is too large to read");
  }
  size_t length = (size_t)size.QuadPart;
  size_t capacity = length + 1;
  char *scratch = (char *)malloc(capacity);
  if (scratch == NULL) {
    return js_throw(env, "ENOMEM", "could not allocate buffer");
  }
  LARGE_INTEGER zero = {0};
  if (!SetFilePointerEx((HANDLE)handle, zero, NULL, FILE_BEGIN)) {
    DWORD err = GetLastError();
    free(scratch);
    throw_errno(env, (int)err);
    return NULL;
  }
  size_t offset = 0;
  while (offset < capacity) {
    DWORD read = 0;
    DWORD chunk = (DWORD)((capacity - offset) > 0xffffffffu ? 0xffffffffu : (capacity - offset));
    if (!ReadFile((HANDLE)handle, scratch + offset, chunk, &read, NULL)) {
      DWORD err = GetLastError();
      free(scratch);
      throw_errno(env, (int)err);
      return NULL;
    }
    if (read == 0) break;
    offset += read;
  }
  if (offset > length) {
    free(scratch);
    return js_throw(env, "EIO", "file changed while being read");
  }
  void *buffer = NULL;
  napi_value result;
  if (napi_create_buffer(env, offset, &buffer, &result) != napi_ok) {
    free(scratch);
    return js_throw(env, "ENOMEM", "could not allocate buffer");
  }
  if (offset > 0) memcpy(buffer, scratch, offset);
  free(scratch);
  return result;
}

static napi_value js_fsync_fd(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  intptr_t handle = 0;
  if (argc < 1 || !get_handle(env, argv[0], &handle)) return NULL;
  if (!FlushFileBuffers((HANDLE)handle)) {
    throw_errno(env, (int)GetLastError());
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_fchmod_fd(napi_env env, napi_callback_info info) {
  (void)env;
  (void)info;
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value make_stat_object_win(napi_env env, BY_HANDLE_FILE_INFORMATION *info) {
  napi_value object;
  napi_create_object(env, &object);
  DWORD attrs = info->dwFileAttributes;
  bool is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
  bool is_link = (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
  uint64_t volume = (uint64_t)info->dwVolumeSerialNumber;
  uint64_t file_index = ((uint64_t)info->nFileIndexHigh << 32) | (uint64_t)info->nFileIndexLow;
  set_stat_property(env, object, "dev", (double)volume);
  set_stat_property(env, object, "ino", (double)file_index);
  set_bigint_property(env, object, "devBig", volume);
  set_bigint_property(env, object, "inoBig", file_index);
  set_stat_property(env, object, "size", (double)(((uint64_t)info->nFileSizeHigh << 32) | info->nFileSizeLow));
  set_stat_property(env, object, "nlink", (double)info->nNumberOfLinks);
  set_stat_property(env, object, "mode", is_dir || is_link ? 0 : 0600);
  set_stat_property(env, object, "uid", 0);
  uint64_t ticks = ((uint64_t)info->ftLastWriteTime.dwHighDateTime << 32) | info->ftLastWriteTime.dwLowDateTime;
  set_stat_property(env, object, "mtimeMs", (double)ticks / 10000.0 - 11644473600000.0);
  set_bool_property(env, object, "isFile", !is_dir && !is_link);
  set_bool_property(env, object, "isDirectory", is_dir);
  set_bool_property(env, object, "isSymbolicLink", is_link);
  return object;
}

static napi_value js_fstat_fd(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  intptr_t handle = 0;
  if (argc < 1 || !get_handle(env, argv[0], &handle)) return NULL;
  BY_HANDLE_FILE_INFORMATION file_info;
  if (!GetFileInformationByHandle((HANDLE)handle, &file_info)) {
    throw_errno(env, (int)GetLastError());
    return NULL;
  }
  return make_stat_object_win(env, &file_info);
}

static napi_value js_stat_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "statAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  HANDLE handle = NULL;
  NTSTATUS status = win_open_relative(
    wide, (HANDLE)dir, FILE_READ_ATTRIBUTES | SYNCHRONIZE, WIN_SHARE_ALL,
    FILE_OPEN, FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT, &handle);
  free(wide);
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  BY_HANDLE_FILE_INFORMATION file_info;
  DWORD err = 0;
  if (!win_query_handle(handle, &file_info, &err)) {
    CloseHandle(handle);
    throw_errno(env, (int)err);
    return NULL;
  }
  CloseHandle(handle);
  return make_stat_object_win(env, &file_info);
}
static napi_value js_rename_at(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) return js_throw(env, "EINVAL", "renameAt requires handle, old and new names");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *old_name = NULL;
  char *new_name = NULL;
  if (!get_string(env, argv[1], &old_name)) return NULL;
  if (!get_string(env, argv[2], &new_name)) {
    free(old_name);
    return NULL;
  }
  if (!safe_component(old_name) || !safe_component(new_name)) {
    free(old_name);
    free(new_name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  bool replace = false;
  if (argc >= 4) {
    bool parsed_replace = false;
    if (napi_get_value_bool(env, argv[3], &parsed_replace) != napi_ok) {
      free(old_name);
      free(new_name);
      return js_throw(env, "EINVAL", "renameAt replace must be a boolean");
    }
    replace = parsed_replace;
  }
  wchar_t *old_wide = utf8_to_wide(old_name);
  wchar_t *new_wide = utf8_to_wide(new_name);
  free(old_name);
  free(new_name);
  if (old_wide == NULL || new_wide == NULL) {
    free(old_wide);
    free(new_wide);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  if (wcslen(new_wide) > 255) {
    free(old_wide);
    free(new_wide);
    return js_throw(env, "ENAMETOOLONG", "file name too long");
  }
  HANDLE source = NULL;
  NTSTATUS status = win_open_relative(
    old_wide, (HANDLE)dir,
    DELETE | SYNCHRONIZE | GENERIC_READ | GENERIC_WRITE | FILE_READ_ATTRIBUTES,
    WIN_SHARE_ALL, FILE_OPEN,
    FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT,
    &source);
  free(old_wide);
  if (win_nt_failed(status)) {
    free(new_wide);
    throw_ntstatus(env, status);
    return NULL;
  }
  size_t name_len = wcslen(new_wide);
  size_t info_size = offsetof(WIN_FILE_RENAME_INFO, FileName) + (name_len + 1) * sizeof(wchar_t);
  if (info_size > 0xFFFFFFFFu || name_len * sizeof(wchar_t) > 0xFFFFFFFFu) {
    CloseHandle(source);
    free(new_wide);
    return js_throw(env, "EINVAL", "file name too long");
  }
  WIN_FILE_RENAME_INFO *rename_info = (WIN_FILE_RENAME_INFO *)calloc(1, info_size);
  if (rename_info == NULL) {
    CloseHandle(source);
    free(new_wide);
    return js_throw(env, "ENOMEM", "out of memory");
  }
  rename_info->ReplaceIfExists = replace ? TRUE : FALSE;
  rename_info->RootDirectory = (HANDLE)dir;
  rename_info->FileNameLength = (ULONG)(name_len * sizeof(wchar_t));
  memcpy(rename_info->FileName, new_wide, name_len * sizeof(wchar_t));
  free(new_wide);
  IO_STATUS_BLOCK io_status;
  memset(&io_status, 0, sizeof(io_status));
  status = win_nt_set_information_file(source, &io_status, rename_info,
                                       (ULONG)info_size, WIN_FILE_RENAME_INFORMATION_CLASS);
  free(rename_info);
  CloseHandle(source);
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}
static napi_value js_list_dir(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "listDir requires a handle");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  if (!win_load_ntdll()) return js_throw(env, "ENOSYS", "NtQueryDirectoryFile is unavailable");
  unsigned char buffer[65536];
  napi_value array;
  napi_create_array(env, &array);
  uint32_t count = 0;
  BOOLEAN restart = TRUE;
  for (;;) {
    IO_STATUS_BLOCK io_status;
    memset(&io_status, 0, sizeof(io_status));
    NTSTATUS status = win_nt_query_directory_file(
      (HANDLE)dir, NULL, NULL, NULL, &io_status, buffer, (ULONG)sizeof(buffer),
      WIN_FILE_DIRECTORY_INFORMATION_CLASS, FALSE, NULL, restart);
    restart = FALSE;
    if (status == WIN_STATUS_NO_MORE_FILES) break;
    if (win_nt_failed(status)) {
      throw_ntstatus(env, status);
      return NULL;
    }
    size_t offset = 0;
    for (;;) {
      if (offset + sizeof(WIN_FILE_DIRECTORY_INFORMATION) > sizeof(buffer)) break;
      WIN_FILE_DIRECTORY_INFORMATION *entry =
        (WIN_FILE_DIRECTORY_INFORMATION *)(buffer + offset);
      if (entry->FileNameLength > 0) {
        size_t chars = entry->FileNameLength / sizeof(WCHAR);
        if (!(chars == 1 && entry->FileName[0] == L'.') &&
            !(chars == 2 && entry->FileName[0] == L'.' && entry->FileName[1] == L'.')) {
          int needed = WideCharToMultiByte(CP_UTF8, 0, entry->FileName, (int)chars,
                                           NULL, 0, NULL, NULL);
          if (needed > 0) {
            char *utf8 = (char *)malloc((size_t)needed + 1);
            if (utf8 == NULL) return js_throw(env, "ENOMEM", "out of memory");
            WideCharToMultiByte(CP_UTF8, 0, entry->FileName, (int)chars,
                                utf8, needed, NULL, NULL);
            utf8[needed] = '\0';
            napi_value name;
            napi_create_string_utf8(env, utf8, (size_t)needed, &name);
            free(utf8);
            napi_set_element(env, array, count, name);
            count += 1;
          }
        }
      }
      if (entry->NextEntryOffset == 0) break;
      offset += entry->NextEntryOffset;
      if (offset >= sizeof(buffer)) break;
    }
  }
  return array;
}

static napi_value js_remove_dir_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "removeDirAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  HANDLE handle = NULL;
  NTSTATUS status = win_open_relative(
    wide, (HANDLE)dir, DELETE | SYNCHRONIZE | FILE_READ_ATTRIBUTES, WIN_SHARE_ALL,
    FILE_OPEN,
    FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT |
      FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT,
    &handle);
  free(wide);
  if (status == WIN_STATUS_OBJECT_NAME_NOT_FOUND || status == WIN_STATUS_OBJECT_PATH_NOT_FOUND) {
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    return undefined;
  }
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  WIN_FILE_DISPOSITION_INFO disposition;
  disposition.DeleteFile = TRUE;
  IO_STATUS_BLOCK io_status;
  memset(&io_status, 0, sizeof(io_status));
  status = win_nt_set_information_file(
    handle, &io_status, &disposition, sizeof(disposition),
    WIN_FILE_DISPOSITION_INFORMATION_CLASS);
  CloseHandle(handle);
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value js_dir_path(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "dirPath requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  wchar_t wide[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)handle, wide, sizeof(wide) / sizeof(wchar_t), &err)) {
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t normalized[32768];
  if (wcsncmp(wide, L"\\\\?\\UNC\\", 8) == 0) {
    if (swprintf(normalized, sizeof(normalized) / sizeof(wchar_t), L"\\\\%ls", wide + 8) <= 0) {
      return js_throw(env, "EIO", "could not normalize directory path");
    }
  } else if (wcsncmp(wide, L"\\\\?\\", 4) == 0) {
    if (swprintf(normalized, sizeof(normalized) / sizeof(wchar_t), L"%ls", wide + 4) <= 0) {
      return js_throw(env, "EIO", "could not normalize directory path");
    }
  } else {
    if (swprintf(normalized, sizeof(normalized) / sizeof(wchar_t), L"%ls", wide) <= 0) {
      return js_throw(env, "EIO", "could not normalize directory path");
    }
  }
  int needed = WideCharToMultiByte(CP_UTF8, 0, normalized, -1, NULL, 0, NULL, NULL);
  if (needed <= 0) return js_throw(env, "EIO", "could not convert directory path");
  char *utf8 = (char *)malloc((size_t)needed);
  if (utf8 == NULL) return js_throw(env, "ENOMEM", "out of memory");
  WideCharToMultiByte(CP_UTF8, 0, normalized, -1, utf8, needed, NULL, NULL);
  napi_value result;
  napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &result);
  free(utf8);
  return result;
}
static napi_value js_unlink_at(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "unlinkAt requires handle and name");
  intptr_t dir = 0;
  if (!get_handle(env, argv[0], &dir)) return NULL;
  char *name = NULL;
  if (!get_string(env, argv[1], &name)) return NULL;
  if (!safe_component(name)) {
    free(name);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  HANDLE handle = NULL;
  NTSTATUS status = win_open_relative(
    wide, (HANDLE)dir,
    DELETE | SYNCHRONIZE | FILE_READ_ATTRIBUTES | GENERIC_READ,
    WIN_SHARE_ALL, FILE_OPEN,
    FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT,
    &handle);
  free(wide);
  if (status == WIN_STATUS_OBJECT_NAME_NOT_FOUND || status == WIN_STATUS_OBJECT_PATH_NOT_FOUND) {
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    return undefined;
  }
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  BY_HANDLE_FILE_INFORMATION file_info;
  DWORD info_err = 0;
  if (!win_query_handle(handle, &file_info, &info_err)) {
    CloseHandle(handle);
    throw_errno(env, (int)info_err);
    return NULL;
  }
  if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
      (file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
    CloseHandle(handle);
    return js_throw(env, "EISDIR", "unlinkAt requires a non-directory entry");
  }
  WIN_FILE_DISPOSITION_INFO disposition;
  disposition.DeleteFile = TRUE;
  IO_STATUS_BLOCK io_status;
  memset(&io_status, 0, sizeof(io_status));
  status = win_nt_set_information_file(
    handle, &io_status, &disposition, sizeof(disposition),
    WIN_FILE_DISPOSITION_INFORMATION_CLASS);
  CloseHandle(handle);
  if (win_nt_failed(status)) {
    throw_ntstatus(env, status);
    return NULL;
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

#endif

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    {"openDir", NULL, js_open_root_dir, NULL, NULL, NULL, napi_default, NULL},
    {"openDirAt", NULL, js_open_dir_at, NULL, NULL, NULL, napi_default, NULL},
    {"openTemp", NULL, js_open_temp, NULL, NULL, NULL, napi_default, NULL},
    {"openExistingAt", NULL, js_open_existing_at, NULL, NULL, NULL, napi_default, NULL},
    {"closeHandle", NULL, js_close_handle, NULL, NULL, NULL, napi_default, NULL},
    {"writeAll", NULL, js_write_all, NULL, NULL, NULL, napi_default, NULL},
    {"readAll", NULL, js_read_all, NULL, NULL, NULL, napi_default, NULL},
    {"fsyncFd", NULL, js_fsync_fd, NULL, NULL, NULL, napi_default, NULL},
    {"fchmodFd", NULL, js_fchmod_fd, NULL, NULL, NULL, napi_default, NULL},
    {"fstatFd", NULL, js_fstat_fd, NULL, NULL, NULL, napi_default, NULL},
    {"statAt", NULL, js_stat_at, NULL, NULL, NULL, napi_default, NULL},
    {"renameAt", NULL, js_rename_at, NULL, NULL, NULL, napi_default, NULL},
    {"unlinkAt", NULL, js_unlink_at, NULL, NULL, NULL, napi_default, NULL},
    {"removeDirAt", NULL, js_remove_dir_at, NULL, NULL, NULL, napi_default, NULL},
    {"listDir", NULL, js_list_dir, NULL, NULL, NULL, napi_default, NULL},
    {"dirPath", NULL, js_dir_path, NULL, NULL, NULL, napi_default, NULL},
    {"createJobObject", NULL, js_create_job_object, NULL, NULL, NULL, napi_default, NULL},
    {"openJobObject", NULL, js_open_job_object, NULL, NULL, NULL, napi_default, NULL},
    {"assignProcessToJobObject", NULL, js_assign_process_to_job_object, NULL, NULL, NULL, napi_default, NULL},
    {"terminateJobObject", NULL, js_terminate_job_object, NULL, NULL, NULL, napi_default, NULL},
    {"closeJobObject", NULL, js_close_job_object, NULL, NULL, NULL, napi_default, NULL}
  };
  napi_define_properties(env, exports,
                         sizeof(properties) / sizeof(properties[0]),
                         properties);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
