import errno
import os
import pathlib
import signal
import subprocess
import sys
from typing import Any, Dict, List, Optional

from .protocol import report_warning


def teardown_client(client: Any) -> None:
    if client is None:
        return
    debug = getattr(client, "_ipynb_debug", None)
    close_debug = getattr(debug, "close", None)
    if callable(close_debug):
        try:
            close_debug()
        except Exception as exc:
            report_warning("closing debugger", exc)
    if getattr(client, "_ipynb_external", False):
        # External kernels belong to their caller.  Only release our local
        # channels; NotebookClient's cleanup/shutdown methods affect the kernel.
        kc = getattr(client, "kc", None)
        stop = getattr(kc, "stop_channels", None)
        if callable(stop):
            try:
                stop()
            except Exception as exc:
                report_warning("stopping external kernel channels", exc)
        stop_event = getattr(client, "_ipynb_observer_stop", None)
        if stop_event is not None:
            stop_event.set()
            client._ipynb_observer.join(timeout=3)
        return
    for name in (
        "_cleanup_kernel",
        "cleanup_kernel",
        "cleanup_resources",
        "shutdown_kernel",
    ):
        method = getattr(client, name, None)
        if callable(method):
            try:
                method()
            except Exception as exc:
                report_warning(f"tearing down client via {name}", exc)


def get_kernel_pid(client: Any) -> Optional[int]:
    if getattr(client, "_ipynb_external", False):
        return None
    km = getattr(client, "km", None)
    provisioner = getattr(km, "provisioner", None)
    pid = getattr(provisioner, "pid", None)
    if not isinstance(pid, int):
        pid = getattr(km, "kernel_pid", None)
    return pid if isinstance(pid, int) and pid > 0 else None


def _host_self_pid() -> Optional[int]:
    if not sys.platform.startswith("linux"):
        return None
    try:
        host = int(os.readlink("/proc/self"))
    except (OSError, ValueError):
        return None
    return host if host != os.getpid() else None


def _read_proc_nspid(host_pid: int) -> Optional[List[int]]:
    try:
        status = pathlib.Path(f"/proc/{host_pid}/status").read_text()
    except OSError:
        return None
    for line in status.splitlines():
        if line.startswith("NSpid:"):
            try:
                return [int(value) for value in line.split()[1:]]
            except ValueError:
                return None
    return None


def _windows_parent_map() -> Dict[int, int]:
    try:
        import ctypes
        from ctypes import wintypes

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", ctypes.c_wchar * 260),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(PROCESSENTRY32W),
        ]
        kernel32.Process32FirstW.restype = wintypes.BOOL
        kernel32.Process32NextW.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(PROCESSENTRY32W),
        ]
        kernel32.Process32NextW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        snapshot = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
        if not snapshot or snapshot == ctypes.c_void_p(-1).value:
            raise OSError(ctypes.get_last_error(), "CreateToolhelp32Snapshot failed")
        parent_of: Dict[int, int] = {}
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        try:
            ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
            while ok:
                parent_of[int(entry.th32ProcessID)] = int(entry.th32ParentProcessID)
                ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
        finally:
            kernel32.CloseHandle(snapshot)
        return parent_of
    except Exception as exc:
        report_warning("listing descendant processes", exc)
        return {}


_DARWIN_MAX_PROCESSES = 32768
_DARWIN_PROC_ALL_PIDS = 1
_DARWIN_PROC_PIDT_SHORTBSDINFO = 13
_PS_OUTPUT_LIMIT_BYTES = 1_000_000
_PS_TIMEOUT_SECONDS = 5
_WINDOWS_PARENT_JOB_ENV = "OPENCODE_IPYNB_WINDOWS_JOB_NAME"


def _load_darwin_libproc() -> Any:
    import ctypes

    libproc: Any = None
    last_error: Optional[OSError] = None
    for name in ("/usr/lib/libproc.dylib", "libproc.dylib"):
        try:
            libproc = ctypes.CDLL(name, use_errno=True)
            break
        except OSError as exc:
            last_error = exc
    if libproc is None:
        raise last_error if last_error is not None else OSError("libproc unavailable")
    libproc.proc_listpids.argtypes = [
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_int,
    ]
    libproc.proc_listpids.restype = ctypes.c_int
    libproc.proc_pidinfo.argtypes = [
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_uint64,
        ctypes.c_void_p,
        ctypes.c_int,
    ]
    libproc.proc_pidinfo.restype = ctypes.c_int
    return libproc


def _darwin_libproc_parent_map(libproc: Any) -> Dict[int, int]:
    import ctypes

    class ProcBsdShortInfo(ctypes.Structure):
        _fields_ = [
            ("pbsi_pid", ctypes.c_uint32),
            ("pbsi_ppid", ctypes.c_uint32),
            ("pbsi_pgid", ctypes.c_uint32),
            ("pbsi_status", ctypes.c_uint32),
            ("pbsi_comm", ctypes.c_char * 16),
            ("pbsi_flags", ctypes.c_uint32),
            ("pbsi_uid", ctypes.c_uint32),
            ("pbsi_gid", ctypes.c_uint32),
            ("pbsi_ruid", ctypes.c_uint32),
            ("pbsi_rgid", ctypes.c_uint32),
            ("pbsi_svuid", ctypes.c_uint32),
            ("pbsi_svgid", ctypes.c_uint32),
            ("pbsi_rfu", ctypes.c_uint32),
        ]

    pid_size = ctypes.sizeof(ctypes.c_int32)
    max_bytes = _DARWIN_MAX_PROCESSES * pid_size
    ctypes.set_errno(0)
    needed = libproc.proc_listpids(_DARWIN_PROC_ALL_PIDS, 0, None, 0)
    if needed <= 0:
        if needed < 0:
            raise OSError(
                ctypes.get_errno() or errno.EIO,
                f"proc_listpids returned {needed}",
            )
        error = ctypes.get_errno()
        if error not in (0, errno.ESRCH):
            raise OSError(error, f"proc_listpids returned {needed}")
        return {}
    allocated = min(needed, max_bytes)
    if needed > max_bytes:
        report_warning(
            "listing descendant processes via libproc",
            ValueError(
                f"process count {needed // pid_size} exceeds limit {_DARWIN_MAX_PROCESSES}"
            ),
        )
    capacity = allocated // pid_size
    if capacity <= 0:
        raise OSError(errno.EINVAL, f"invalid pid buffer size {needed}")
    buffer = ctypes.create_string_buffer(capacity * pid_size)
    buffer_size = ctypes.sizeof(buffer)
    buffer_pointer = ctypes.cast(buffer, ctypes.c_void_p)
    ctypes.set_errno(0)
    written = libproc.proc_listpids(
        _DARWIN_PROC_ALL_PIDS, 0, buffer_pointer, buffer_size
    )
    if written < 0:
        raise OSError(
            ctypes.get_errno() or errno.EIO,
            f"proc_listpids returned {written}",
        )
    if written == 0:
        error = ctypes.get_errno()
        if error not in (0, errno.ESRCH):
            raise OSError(error, f"proc_listpids returned {written}")
        return {}
    if written > buffer_size:
        report_warning(
            "listing descendant processes via libproc",
            ValueError(f"proc_listpids returned {written} bytes for {buffer_size}"),
        )
        written = buffer_size
    count = written // pid_size
    if count <= 0:
        return {}
    pids = (ctypes.c_int32 * count).from_buffer(buffer)
    parent_of: Dict[int, int] = {}
    info = ProcBsdShortInfo()
    info_size = ctypes.sizeof(info)
    info_pointer = ctypes.cast(ctypes.byref(info), ctypes.c_void_p)
    denied = 0
    for raw_pid in pids:
        pid = int(raw_pid)
        if pid <= 0:
            continue
        ctypes.set_errno(0)
        copied = libproc.proc_pidinfo(
            pid,
            _DARWIN_PROC_PIDT_SHORTBSDINFO,
            0,
            info_pointer,
            info_size,
        )
        if copied == 0:
            error = ctypes.get_errno()
            if error in (0, errno.ESRCH, errno.ENOENT):
                continue
            if error in (errno.EPERM, errno.EACCES):
                denied += 1
                continue
            report_warning(
                "reading process table entry via libproc",
                OSError(error, f"proc_pidinfo failed for pid {pid}"),
            )
            continue
        if copied != info_size:
            report_warning(
                "reading process table entry via libproc",
                RuntimeError(
                    f"proc_pidinfo returned {copied} of {info_size} bytes for pid {pid}"
                ),
            )
            continue
        parent_of[pid] = int(info.pbsi_ppid)
    if denied > 0:
        report_warning(
            "reading process table entries via libproc",
            PermissionError(
                f"permission denied for {denied} processes; using readable entries"
            ),
        )
    return parent_of


def _bounded_ps_output(
    timeout_s: float = _PS_TIMEOUT_SECONDS,
    limit_bytes: int = _PS_OUTPUT_LIMIT_BYTES,
) -> str:
    import select
    import time

    ps_path = "/bin/ps" if os.path.exists("/bin/ps") else "ps"
    process = subprocess.Popen(
        [ps_path, "-eo", "pid=,ppid="],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    assert process.stdout is not None
    fd = process.stdout.fileno()
    chunks: List[bytes] = []
    total = 0
    deadline = time.monotonic() + timeout_s
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired([ps_path], timeout_s)
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > limit_bytes:
                raise ValueError(f"ps output exceeded {limit_bytes} bytes")
            chunks.append(chunk)
        remaining = max(0.0, deadline - time.monotonic())
        code = process.wait(timeout=remaining)
        if code != 0:
            raise subprocess.CalledProcessError(code, [ps_path])
        return b"".join(chunks).decode("utf-8", errors="replace")
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        process.stdout.close()


def _ps_parent_map() -> Dict[int, int]:
    parent_of: Dict[int, int] = {}
    try:
        output = _bounded_ps_output()
    except Exception as exc:
        report_warning("listing descendant processes", exc)
        return {}
    for line in output.splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue
        try:
            parent_of[int(parts[0])] = int(parts[1])
        except ValueError as exc:
            report_warning("parsing process table entry", exc)
    return parent_of


def _darwin_parent_map() -> Dict[int, int]:
    try:
        libproc = _load_darwin_libproc()
        return _darwin_libproc_parent_map(libproc)
    except Exception as exc:
        report_warning("listing descendant processes via libproc", exc)
    return _ps_parent_map()


def _proc_parent_map() -> Dict[int, int]:
    if sys.platform == "win32":
        return _windows_parent_map()
    if sys.platform == "darwin":
        return _darwin_parent_map()
    parent_of: Dict[int, int] = {}
    proc = pathlib.Path("/proc")
    if proc.is_dir():
        for entry in proc.iterdir():
            if not entry.name.isdigit():
                continue
            try:
                stat = (entry / "stat").read_text()
                pid = int(entry.name)
                rest = stat[stat.rfind(")") + 2 :].split()
                parent_of[pid] = int(rest[1])
            except (FileNotFoundError, ProcessLookupError):
                continue
            except (OSError, ValueError, IndexError) as exc:
                report_warning("reading process table entry", exc)
                continue
    else:
        return _ps_parent_map()
    return parent_of


def _descendants_from_map(root_pid: int, parent_of: Dict[int, int]) -> List[int]:
    children: Dict[int, List[int]] = {}
    for pid, parent in parent_of.items():
        children.setdefault(parent, []).append(pid)
    found: List[int] = []
    seen = {root_pid}
    stack = list(children.get(root_pid, []))
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        found.append(pid)
        stack.extend(children.get(pid, []))
    return found


def descendant_pids(root_pid: int) -> List[int]:
    host_self = _host_self_pid()
    parent_of = _proc_parent_map()
    if host_self is None:
        return _descendants_from_map(root_pid, parent_of)
    self_nspid = _read_proc_nspid(host_self)
    if not self_nspid:
        return []
    depth = len(self_nspid) - 1
    host_subtree = _descendants_from_map(host_self, parent_of)
    if root_pid == os.getpid() or root_pid == self_nspid[-1]:
        root_host: Optional[int] = host_self
    else:
        root_host = None
        for host_pid in host_subtree:
            nspid = _read_proc_nspid(host_pid)
            if nspid is not None and len(nspid) > depth and nspid[depth] == root_pid:
                root_host = host_pid
                break
    if root_host is None:
        return []
    result: List[int] = []
    for host_pid in _descendants_from_map(root_host, parent_of):
        nspid = _read_proc_nspid(host_pid)
        if nspid is not None and len(nspid) > depth and nspid[depth] > 0:
            result.append(nspid[depth])
    return result


def reported_kernel_pid_for(pid: Optional[int]) -> Optional[int]:
    if pid is None:
        return None
    host_self = _host_self_pid()
    if host_self is None:
        return pid
    self_nspid = _read_proc_nspid(host_self)
    if not self_nspid:
        return None
    depth = len(self_nspid) - 1
    if pid == os.getpid() or pid == self_nspid[-1]:
        return host_self
    parent_of = _proc_parent_map()
    for host_pid in _descendants_from_map(host_self, parent_of):
        nspid = _read_proc_nspid(host_pid)
        if nspid is not None and len(nspid) > depth and nspid[depth] == pid:
            return host_pid
    return None


def become_subreaper() -> None:
    if sys.platform == "win32":
        _contain_windows_job()
        return
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(36, 1, 0, 0, 0)
    except Exception as exc:
        report_warning("enabling child subreaper", exc)


_WINDOWS_JOB_HANDLE: Any = None
_WINDOWS_JOB_CONTAINED = False


def _take_windows_parent_job_name() -> Optional[str]:
    name = os.environ.pop(_WINDOWS_PARENT_JOB_ENV, None)
    return name if isinstance(name, str) and name else None


def _attach_windows_parent_job(kernel32: Any, wintypes: Any, ctypes: Any) -> bool:
    name = _take_windows_parent_job_name()
    if name is None:
        return False
    kernel32.OpenJobObjectW.argtypes = [
        wintypes.DWORD,
        wintypes.BOOL,
        wintypes.LPCWSTR,
    ]
    kernel32.OpenJobObjectW.restype = wintypes.HANDLE
    job = kernel32.OpenJobObjectW(0x001F001F, False, name)
    if not job:
        raise OSError(ctypes.get_last_error(), "OpenJobObjectW failed")
    try:
        if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
            raise OSError(ctypes.get_last_error(), "AssignProcessToJobObject failed")
    finally:
        kernel32.CloseHandle(job)
    return True


def _contain_windows_job() -> None:
    global _WINDOWS_JOB_HANDLE, _WINDOWS_JOB_CONTAINED
    if _WINDOWS_JOB_CONTAINED or _WINDOWS_JOB_HANDLE is not None:
        return
    try:
        import ctypes
        from ctypes import wintypes

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
        ]
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        try:
            if _attach_windows_parent_job(kernel32, wintypes, ctypes):
                _WINDOWS_JOB_CONTAINED = True
                return
        except Exception as exc:
            report_warning("joining the parent Windows job object", exc)
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            raise OSError(ctypes.get_last_error(), "CreateJobObjectW failed")
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = 0x00002000
        if not kernel32.SetInformationJobObject(
            job, 9, ctypes.byref(info), ctypes.sizeof(info)
        ):
            kernel32.CloseHandle(job)
            raise OSError(ctypes.get_last_error(), "SetInformationJobObject failed")
        process = kernel32.GetCurrentProcess()
        if not kernel32.AssignProcessToJobObject(job, process):
            kernel32.CloseHandle(job)
            raise OSError(ctypes.get_last_error(), "AssignProcessToJobObject failed")
        _WINDOWS_JOB_HANDLE = job
        _WINDOWS_JOB_CONTAINED = True
    except Exception as exc:
        report_warning("isolating helper in a Windows job object", exc)


def kill_kernel_process_group(
    client: Any,
    kernel_pid: Optional[int] = None,
    *,
    get_kernel_pid_fn: Any = get_kernel_pid,
    descendant_pids_fn: Any = descendant_pids,
) -> None:
    if getattr(client, "_ipynb_external", False):
        return
    pid = kernel_pid if kernel_pid is not None else get_kernel_pid_fn(client)
    if pid is None:
        return
    kill_signal = getattr(signal, "SIGKILL", signal.SIGTERM)
    descendants = list(descendant_pids_fn(pid))
    helper_pid = os.getpid()
    if helper_pid != pid:
        extra = [
            child
            for child in descendant_pids_fn(helper_pid)
            if child != helper_pid and child != pid and child not in descendants
        ]
        descendants.extend(extra)
    for child in reversed(descendants):
        try:
            os.kill(child, kill_signal)
        except ProcessLookupError:
            continue
        except OSError as exc:
            report_warning("killing kernel descendant", exc)
    try:
        if hasattr(os, "killpg") and hasattr(os, "getpgid"):
            os.killpg(os.getpgid(pid), kill_signal)
        else:
            os.kill(pid, kill_signal)
    except ProcessLookupError:
        return
    except Exception as exc:
        report_warning("killing kernel process group", exc)
        try:
            os.kill(pid, kill_signal)
        except ProcessLookupError:
            return
        except Exception as fallback_exc:
            report_warning("killing kernel process", fallback_exc)
