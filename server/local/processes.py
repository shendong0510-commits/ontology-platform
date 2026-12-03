"""管理本机开发子进程的启动、输出和退出清理。"""

import os
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]


def npm_command(arguments: list[str]) -> list[str] | str:
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if npm is None:
        raise RuntimeError("找不到 npm.cmd；请先准备 Node 24")
    if os.name == "nt":
        # A raw command line avoids CreateProcess escaping quotes for cmd a second time.
        parts = [npm, *arguments]
        if any(any(char in part for char in '\r\n&|<>^%!"') for part in parts):
            raise ValueError("npm.cmd 参数含不支持的 shell 字符")
        command = " ".join(f'"{part}"' for part in parts)
        comspec = os.environ.get("COMSPEC", "cmd.exe")
        return f'"{comspec}" /d /s /c "{command}"'
    return [npm, *arguments]


class ChildTree:
    def __init__(self) -> None:
        self.process: subprocess.Popen[str] | None = None
        self.job: Any = None
        if os.name == "nt":
            import win32job

            self.job = win32job.CreateJobObject(None, f"OntologyPlatform-{uuid4().hex}")
            info = win32job.QueryInformationJobObject(
                self.job, win32job.JobObjectExtendedLimitInformation
            )
            info["BasicLimitInformation"]["LimitFlags"] |= (
                win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            )
            win32job.SetInformationJobObject(
                self.job, win32job.JobObjectExtendedLimitInformation, info
            )

    def start(self, command: list[str]) -> subprocess.Popen[str]:
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        environment = {**os.environ, "PYTHONUTF8": "1", "NO_COLOR": "1"}
        environment.pop("FORCE_COLOR", None)
        self.process = subprocess.Popen(
            command,
            cwd=ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
            creationflags=flags,
            start_new_session=os.name != "nt",
            env=environment,
        )
        try:
            if os.name == "nt":
                import win32api
                import win32con
                import win32job

                handle = win32api.OpenProcess(
                    win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE,
                    False,
                    self.process.pid,
                )
                try:
                    win32job.AssignProcessToJobObject(self.job, handle)
                finally:
                    handle.Close()
            # The helper waits here until the whole descendant tree is owned by this job.
            assert self.process.stdin is not None
            self.process.stdin.write("start\n")
            self.process.stdin.close()
        except BaseException:
            self.process.kill()
            self.process.wait(timeout=5)
            raise
        return self.process

    def close(self) -> None:
        if self.job is not None:
            import win32job

            win32job.TerminateJobObject(self.job, 1)
            self.job.Close()
            self.job = None
        elif sys.platform != "win32" and self.process is not None and self.process.poll() is None:
            os.killpg(self.process.pid, signal.SIGTERM)
        if self.process is not None:
            self.process.wait(timeout=10)
            if self.process.stdout is not None:
                self.process.stdout.close()
