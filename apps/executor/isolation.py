"""Linux 子进程在导入登记代码前收窄权限。任一步不支持就退出。"""

import ctypes as c
import errno
import os
import resource
import struct
import sys
from pathlib import Path


def require(condition):
    if not condition:
        raise RuntimeError("执行环境不满足隔离条件")


def check_container():
    require(sys.version_info[:3] == (3, 15, 3))
    require(os.getuid() == os.getgid() == 65532)
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines())
    require(int(status["CapEff"], 16) == 0 and int(status["NoNewPrivs"]) == 1)
    require(os.listdir("/sys/class/net") == ["lo"])
    for path in ("/", "/artifacts", "/opt/executor"):
        require(os.statvfs(path).f_flag & os.ST_RDONLY)
    group = Path("/sys/fs/cgroup")
    require(int((group / "memory.max").read_text()) <= 320 << 20)
    require(int((group / "memory.swap.max").read_text()) == 0)
    require(int((group / "pids.max").read_text()) <= 64)
    quota, period = map(int, (group / "cpu.max").read_text().split())
    require(0 < quota <= period)


def limits():
    os.environ.clear()
    for kind, bound in (
        (resource.RLIMIT_AS, 256 << 20),
        (resource.RLIMIT_CPU, 2),
        (resource.RLIMIT_NOFILE, 32),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (bound, bound))


def restrict():
    # Landlock ABI 3 覆盖截至 TRUNCATE 的 15 种文件权限。仅开放标准库和时区库的读取。
    syscall = c.CDLL(None).syscall
    create, add, enforce = 444, 445, 446
    require(syscall(create, 0, 0, 1) >= 3)
    mask = c.c_uint64((1 << 15) - 1)
    rules = syscall(create, c.byref(mask), c.sizeof(mask), 0)
    require(rules >= 0)
    sec = c.CDLL("libseccomp.so.2")
    try:
        for path in ("/usr/local/lib/python3.15", "/usr/share/zoneinfo", "/usr/lib"):
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                read = (1 << 2) | (1 << 3)
                rule = c.create_string_buffer(struct.pack("=Qi", read, fd))
                require(syscall(add, rules, 1, c.byref(rule), 0) == 0)
            finally:
                os.close(fd)
        require(syscall(enforce, rules, 0) == 0)
    finally:
        os.close(rules)

    # 默认拒绝。不能创建套接字、子进程或线程，不能发信号、切换进程组或修改文件。
    sec.seccomp_init.restype = c.c_void_p
    sec.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
    sec.seccomp_load.argtypes = [c.c_void_p]
    sec.seccomp_release.argtypes = [c.c_void_p]
    ctx = sec.seccomp_init(0x00050000 | errno.EPERM)
    require(ctx)
    try:
        allowed = """
            read readv write writev close pread64 lseek fcntl getdents64 openat
            newfstatat fstat statx readlink readlinkat access faccessat getcwd
            mmap munmap mprotect brk mremap madvise futex sched_yield
            rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack
            clock_gettime clock_nanosleep nanosleep gettimeofday getrandom
            getpid gettid getuid geteuid getgid getegid getrusage exit exit_group
        """
        for name in allowed.split():
            number = sec.seccomp_syscall_resolve_name(name.encode("ascii"))
            require(number >= 0)
            require(sec.seccomp_rule_add(ctx, 0x7FFF0000, number, 0) == 0)
        require(sec.seccomp_load(ctx) == 0)
    finally:
        sec.seccomp_release(ctx)
