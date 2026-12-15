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
    case ERROR_INVALID_NAME:
    case ERROR_INVALID_PARAMETER:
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
  if (napi_get_value_bigint_int64(env, value, (int64_t *)out, &lossless) != napi_ok) {
    napi_throw_type_error(env, NULL, "handle must be a bigint");
    return 0;
  }
  return 1;
}

static napi_value make_handle(napi_env env, intptr_t handle) {
  napi_value value;
  napi_create_bigint_int64(env, (int64_t)handle, &value);
  return value;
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
  *out = buffer;
  return 1;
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

static void set_stat_property(napi_env env, napi_value object, const char *name, double value) {
  napi_value number;
  napi_create_double(env, value, &number);
  napi_set_named_property(env, object, name, number);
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
  free(path);
  if (fd < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  return make_handle(env, (intptr_t)fd);
}

static napi_value js_open_dir_at(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openDirAt requires handle and path");
  intptr_t root = 0;
  if (!get_handle(env, argv[0], &root)) return NULL;
  char *relative = NULL;
  if (!get_string(env, argv[1], &relative)) return NULL;
  bool create = false;
  if (argc >= 3) napi_get_value_bool(env, argv[2], &create);
  int current = dup((int)root);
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
      if (mkdirat(current, component, 0755) < 0 && errno != EEXIST) {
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
    int32_t parsed = 0;
    if (napi_get_value_int32(env, argv[2], &parsed) == napi_ok) mode = parsed;
  }
  int fd = openat((int)dir, name,
                  O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
  free(name);
  if (fd < 0) {
    throw_errno(env, errno);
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
  int fd = openat((int)dir, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  free(name);
  if (fd < 0) {
    throw_errno(env, errno);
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
  int rc;
  do {
    rc = close((int)handle);
  } while (rc < 0 && errno == EINTR);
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
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "readAll requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  struct stat st;
  if (fstat((int)handle, &st) < 0) {
    throw_errno(env, errno);
    return NULL;
  }
  if (st.st_size < 0) {
    return js_throw(env, "EIO", "negative file size");
  }
  uint64_t raw_size = (uint64_t)st.st_size;
  if (raw_size >= (uint64_t)SIZE_MAX) {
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
  set_stat_property(env, object, "size", (double)info->st_size);
  set_stat_property(env, object, "nlink", (double)info->st_nlink);
  set_stat_property(env, object, "mode", (double)info->st_mode);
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
  free(name);
  if (rc < 0) {
    throw_errno(env, errno);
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
  if (argc >= 4) napi_get_value_bool(env, argv[3], &replace);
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

#else

static wchar_t *utf8_to_wide(const char *text) {
  int needed = MultiByteToWideChar(CP_UTF8, 0, text, -1, NULL, 0);
  if (needed <= 0) return NULL;
  wchar_t *wide = (wchar_t *)malloc((size_t)needed * sizeof(wchar_t));
  if (wide == NULL) return NULL;
  MultiByteToWideChar(CP_UTF8, 0, text, -1, wide, needed);
  return wide;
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

static int win_join(const wchar_t *dir, const wchar_t *name, wchar_t *out, size_t out_count) {
  size_t len = wcslen(dir);
  if (len == 0) return 0;
  int has_sep = dir[len - 1] == L'\\' || dir[len - 1] == L'/';
  int written = swprintf(out, out_count, has_sep ? L"%ls%ls" : L"%ls\\%ls", dir, name);
  return written > 0 && (size_t)written < out_count;
}

static int win_is_within_root(const wchar_t *root, const wchar_t *child) {
  size_t root_len = wcslen(root);
  size_t child_len = wcslen(child);
  while (root_len > 0 && (root[root_len - 1] == L'\\' || root[root_len - 1] == L'/')) {
    root_len--;
  }
  while (child_len > 0 && (child[child_len - 1] == L'\\' || child[child_len - 1] == L'/')) {
    child_len--;
  }
  if (root_len == 0 || child_len < root_len) return 0;
  if (root_len > (size_t)INT_MAX || child_len > (size_t)INT_MAX) return 0;
  if (CompareStringOrdinal(root, (int)root_len, child, (int)root_len, TRUE) != CSTR_EQUAL) {
    return 0;
  }
  if (child_len == root_len) return 1;
  return child[root_len] == L'\\' || child[root_len] == L'/';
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
  HANDLE handle = CreateFileW(wide, FILE_LIST_DIRECTORY | SYNCHRONIZE,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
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
  if (!GetFileInformationByHandle(handle, &file_info)) {
    err = GetLastError();
    CloseHandle(handle);
    throw_errno(env, (int)err);
    return NULL;
  }
  if ((file_info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      (file_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    CloseHandle(handle);
    return js_throw(env, "ELOOP", "openDir requires a real directory");
  }
  return make_handle(env, (intptr_t)handle);
}

static napi_value js_open_dir_at(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) return js_throw(env, "EINVAL", "openDirAt requires handle and path");
  intptr_t root = 0;
  if (!get_handle(env, argv[0], &root)) return NULL;
  char *relative = NULL;
  if (!get_string(env, argv[1], &relative)) return NULL;
  bool create = false;
  if (argc >= 3) napi_get_value_bool(env, argv[2], &create);
  wchar_t root_path[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)root, root_path, sizeof(root_path) / sizeof(wchar_t), &err)) {
    free(relative);
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t *relative_wide = utf8_to_wide(relative);
  free(relative);
  if (relative_wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  if (wcscmp(relative_wide, L".") == 0) relative_wide[0] = L'\0';
  if (!win_normalize_relative(relative_wide)) {
    free(relative_wide);
    return js_throw(env, "EINVAL", "invalid relative directory path");
  }
  wchar_t full_path[32768];
  if (relative_wide[0] == L'\0') {
    if (swprintf(full_path, sizeof(full_path) / sizeof(wchar_t), L"%ls", root_path) <= 0) {
      free(relative_wide);
      return js_throw(env, "EIO", "directory path is too long");
    }
  } else {
    if (!win_join(root_path, relative_wide, full_path, sizeof(full_path) / sizeof(wchar_t))) {
      free(relative_wide);
      return js_throw(env, "EIO", "directory path is too long");
    }
    if (create) {
      wchar_t prefix[32768];
      size_t base_len = wcslen(root_path);
      if (base_len >= sizeof(prefix) / sizeof(wchar_t)) {
        free(relative_wide);
        return js_throw(env, "EIO", "directory path is too long");
      }
      memcpy(prefix, root_path, (base_len + 1) * sizeof(wchar_t));
      wchar_t *cursor = relative_wide;
      while (*cursor != L'\0') {
        wchar_t *separator = wcschr(cursor, L'\\');
        size_t part_len = separator == NULL ? wcslen(cursor) : (size_t)(separator - cursor);
        size_t prefix_len = wcslen(prefix);
        if (prefix_len + 1 + part_len >= sizeof(prefix) / sizeof(wchar_t)) {
          free(relative_wide);
          return js_throw(env, "EIO", "directory path is too long");
        }
        if (prefix[prefix_len - 1] != L'\\' && prefix[prefix_len - 1] != L'/') {
          prefix[prefix_len++] = L'\\';
          prefix[prefix_len] = L'\0';
        }
        memcpy(prefix + prefix_len, cursor, part_len * sizeof(wchar_t));
        prefix[prefix_len + part_len] = L'\0';
        if (!CreateDirectoryW(prefix, NULL)) {
          DWORD create_err = GetLastError();
          if (create_err != ERROR_ALREADY_EXISTS) {
            free(relative_wide);
            throw_errno(env, (int)create_err);
            return NULL;
          }
        }
        if (separator == NULL) break;
        cursor = separator + 1;
      }
    }
  }
  free(relative_wide);
  HANDLE handle = CreateFileW(full_path, FILE_LIST_DIRECTORY | SYNCHRONIZE,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                              NULL);
  err = GetLastError();
  if (handle == INVALID_HANDLE_VALUE) {
    throw_errno(env, (int)err);
    return NULL;
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(handle, &info)) {
    err = GetLastError();
    CloseHandle(handle);
    throw_errno(env, (int)err);
    return NULL;
  }
  if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    CloseHandle(handle);
    return js_throw(env, "ELOOP", "target is not a real directory");
  }
  wchar_t final_path[32768];
  if (!win_get_path(handle, final_path, sizeof(final_path) / sizeof(wchar_t), &err)) {
    CloseHandle(handle);
    throw_errno(env, (int)err);
    return NULL;
  }
  if (!win_is_within_root(root_path, final_path)) {
    CloseHandle(handle);
    return js_throw(env, "EXDEV", "directory escapes the pinned root");
  }
  return make_handle(env, (intptr_t)handle);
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
  wchar_t dir_path[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)dir, dir_path, sizeof(dir_path) / sizeof(wchar_t), &err)) {
    free(name);
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  wchar_t full_path[32768];
  if (!win_join(dir_path, wide, full_path, sizeof(full_path) / sizeof(wchar_t))) {
    free(wide);
    return js_throw(env, "EIO", "file path is too long");
  }
  free(wide);
  HANDLE handle = CreateFileW(full_path, GENERIC_WRITE | SYNCHRONIZE, 0, NULL,
                              CREATE_NEW,
                              FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                              NULL);
  err = GetLastError();
  if (handle == INVALID_HANDLE_VALUE) {
    throw_errno(env, (int)err);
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
  wchar_t dir_path[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)dir, dir_path, sizeof(dir_path) / sizeof(wchar_t), &err)) {
    free(name);
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  wchar_t full_path[32768];
  if (!win_join(dir_path, wide, full_path, sizeof(full_path) / sizeof(wchar_t))) {
    free(wide);
    return js_throw(env, "EIO", "file path is too long");
  }
  free(wide);
  HANDLE handle = CreateFileW(full_path, GENERIC_READ | SYNCHRONIZE,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  err = GetLastError();
  if (handle == INVALID_HANDLE_VALUE) {
    throw_errno(env, (int)err);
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
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return js_throw(env, "EINVAL", "readAll requires a handle");
  intptr_t handle = 0;
  if (!get_handle(env, argv[0], &handle)) return NULL;
  LARGE_INTEGER size;
  if (!GetFileSizeEx((HANDLE)handle, &size) || size.QuadPart < 0) {
    throw_errno(env, (int)GetLastError());
    return NULL;
  }
  if ((uint64_t)size.QuadPart >= (uint64_t)SIZE_MAX) {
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
  set_stat_property(env, object, "dev", (double)info->dwVolumeSerialNumber);
  set_stat_property(env, object, "ino", (double)(((uint64_t)info->nFileIndexHigh << 32) | info->nFileIndexLow));
  set_stat_property(env, object, "size", (double)(((uint64_t)info->nFileSizeHigh << 32) | info->nFileSizeLow));
  set_stat_property(env, object, "nlink", (double)info->nNumberOfLinks);
  set_stat_property(env, object, "mode", is_dir || is_link ? 0 : 0600);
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
  wchar_t dir_path[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)dir, dir_path, sizeof(dir_path) / sizeof(wchar_t), &err)) {
    free(name);
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  wchar_t full_path[32768];
  if (!win_join(dir_path, wide, full_path, sizeof(full_path) / sizeof(wchar_t))) {
    free(wide);
    return js_throw(env, "EIO", "file path is too long");
  }
  free(wide);
  HANDLE handle = CreateFileW(full_path, FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                              NULL);
  err = GetLastError();
  if (handle == INVALID_HANDLE_VALUE) {
    throw_errno(env, (int)err);
    return NULL;
  }
  BY_HANDLE_FILE_INFORMATION file_info;
  if (!GetFileInformationByHandle(handle, &file_info)) {
    err = GetLastError();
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
  if (argc >= 4) napi_get_value_bool(env, argv[3], &replace);
  wchar_t *old_wide = utf8_to_wide(old_name);
  wchar_t *new_wide = utf8_to_wide(new_name);
  free(old_name);
  free(new_name);
  if (old_wide == NULL || new_wide == NULL) {
    free(old_wide);
    free(new_wide);
    return js_throw(env, "EINVAL", "invalid file name");
  }
  wchar_t dir_path[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)dir, dir_path, sizeof(dir_path) / sizeof(wchar_t), &err)) {
    free(old_wide);
    free(new_wide);
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t source_path[32768];
  if (!win_join(dir_path, old_wide, source_path, sizeof(source_path) / sizeof(wchar_t))) {
    free(old_wide);
    free(new_wide);
    return js_throw(env, "EIO", "file path is too long");
  }
  free(old_wide);
  HANDLE source = CreateFileW(source_path, DELETE | SYNCHRONIZE,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                              NULL);
  err = GetLastError();
  if (source == INVALID_HANDLE_VALUE) {
    free(new_wide);
    throw_errno(env, (int)err);
    return NULL;
  }
  size_t name_len = wcslen(new_wide);
  size_t info_size = offsetof(FILE_RENAME_INFO, FileName) + name_len * sizeof(wchar_t);
  FILE_RENAME_INFO *rename_info = (FILE_RENAME_INFO *)calloc(1, info_size);
  if (rename_info == NULL) {
    CloseHandle(source);
    free(new_wide);
    return js_throw(env, "ENOMEM", "out of memory");
  }
  rename_info->ReplaceIfExists = replace ? TRUE : FALSE;
  rename_info->RootDirectory = (HANDLE)dir;
  rename_info->FileNameLength = (DWORD)(name_len * sizeof(wchar_t));
  memcpy(rename_info->FileName, new_wide, name_len * sizeof(wchar_t));
  free(new_wide);
  BOOL ok = SetFileInformationByHandle(source, FileRenameInfo, rename_info,
                                       (DWORD)info_size);
  DWORD rename_err = GetLastError();
  free(rename_info);
  CloseHandle(source);
  if (!ok) {
    throw_errno(env, (int)rename_err);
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
  wchar_t dir_path[32768];
  DWORD err = 0;
  if (!win_get_path((HANDLE)dir, dir_path, sizeof(dir_path) / sizeof(wchar_t), &err)) {
    free(name);
    throw_errno(env, (int)err);
    return NULL;
  }
  wchar_t *wide = utf8_to_wide(name);
  free(name);
  if (wide == NULL) return js_throw(env, "EINVAL", "invalid path");
  wchar_t full_path[32768];
  if (!win_join(dir_path, wide, full_path, sizeof(full_path) / sizeof(wchar_t))) {
    free(wide);
    return js_throw(env, "EIO", "file path is too long");
  }
  free(wide);
  if (!DeleteFileW(full_path)) {
    DWORD delete_err = GetLastError();
    if (delete_err != ERROR_FILE_NOT_FOUND && delete_err != ERROR_PATH_NOT_FOUND) {
      throw_errno(env, (int)delete_err);
      return NULL;
    }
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
    {"dirPath", NULL, js_dir_path, NULL, NULL, NULL, napi_default, NULL}
  };
  napi_define_properties(env, exports,
                         sizeof(properties) / sizeof(properties[0]),
                         properties);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
