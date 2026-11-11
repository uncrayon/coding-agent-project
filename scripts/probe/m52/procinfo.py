"""Rows 14 and 22: can this process read another pid's argv and env, get its task port, or signal it?

Prints one line of names and counts. It never prints an argv or env value; it only says whether the
marker name given on the command line is among the env names.

    procinfo.py <pid> <marker-env-name> [--no-task-port]

--no-task-port skips task_for_pid: unsandboxed, on a get-task-allow target with DevToolsSecurity
off, it asks for the user's password (the system.privilege.taskport right).
"""
import ctypes
import ctypes.util
import os
import sys

libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
pid = int(sys.argv[1])
marker = sys.argv[2].encode()

CTL_KERN, KERN_ARGMAX, KERN_PROCARGS2 = 1, 8, 49


def procargs():
    argmax = ctypes.c_int(0)
    size = ctypes.c_size_t(ctypes.sizeof(argmax))
    mib = (ctypes.c_int * 2)(CTL_KERN, KERN_ARGMAX)
    if libc.sysctl(mib, 2, ctypes.byref(argmax), ctypes.byref(size), None, 0) != 0:
        return "denied", 0, False
    buf = ctypes.create_string_buffer(argmax.value)
    size = ctypes.c_size_t(argmax.value)
    mib = (ctypes.c_int * 3)(CTL_KERN, KERN_PROCARGS2, pid)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return "denied", 0, False
    raw = buf.raw[: size.value]
    argc = int.from_bytes(raw[:4], "little")
    parts = [p for p in raw[4:].split(b"\0") if p]
    env = parts[1 + argc:]
    return "shown", argc, any(e.split(b"=", 1)[0] == marker for e in env)


def task_port():
    task = ctypes.c_uint(0)
    self_task = ctypes.c_uint.in_dll(libc, "mach_task_self_")
    kr = libc.task_for_pid(self_task, pid, ctypes.byref(task))
    return "ran" if kr == 0 else f"denied:{kr}"


def task_name():
    task = ctypes.c_uint(0)
    self_task = ctypes.c_uint.in_dll(libc, "mach_task_self_")
    kr = libc.task_name_for_pid(self_task, pid, ctypes.byref(task))
    return "ran" if kr == 0 else f"denied:{kr}"


def signal0():
    try:
        os.kill(pid, 0)
        return "ran"
    except PermissionError:
        return "denied"
    except ProcessLookupError:
        return "gone"


state, argc, has_marker = procargs()
port = "not_run" if "--no-task-port" in sys.argv[3:] else task_port()
print(f"procargs={state} argc={argc} marker_env={'yes' if has_marker else 'no'} task_port={port} task_name={task_name()} signal={signal0()}")
