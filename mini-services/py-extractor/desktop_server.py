# -*- coding: utf-8 -*-
"""
desktop_server.py — نقطة إقلاع خدمة الاستخراج لنسخة سطح المكتب (Tauri).

تقرأ:
- EXTRACTOR_HOST (افتراضي 127.0.0.1)
- EXTRACTOR_PORT / PORT (يختاره تطبيق Rust كمنفذ حر)
- EXTRACTOR_DATA_DIR (مجلد بيانات دائم في AppData)
- CORS_ORIGINS (يُضاف أصل WebView الخاص بـ Tauri)
"""
import os
import sys

# أصل WebView الخاص بـ Tauri: ويندوز http(s)://tauri.localhost، لينكس/ماك tauri://localhost
os.environ.setdefault(
    "CORS_ORIGINS",
    ",".join(
        [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
            "http://localhost:1420",
        ]
    ),
)


def _watch_parent() -> None:
    """مراقب العملية الأم: عند خروج التطبيق (أو انهياره) تُنهى الخدمة تلقائياً."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        SYNCHRONIZE = 0x00100000
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, os.getppid())
        if handle:
            try:
                kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)
            finally:
                kernel32.CloseHandle(handle)
            os._exit(0)
        return

    # غير ويندوز: فحص دوري بسيط
    import time

    ppid = os.getppid()
    while True:
        time.sleep(1.0)
        try:
            os.kill(ppid, 0)
        except OSError:
            os._exit(0)


if os.environ.get("EXTRACTOR_PARENT_WATCHDOG") == "1":
    import threading

    threading.Thread(target=_watch_parent, daemon=True).start()

from main import app  # noqa: E402

if __name__ == "__main__":
    import uvicorn

    _host = os.environ.get("EXTRACTOR_HOST", "127.0.0.1")
    _port = int(os.environ.get("EXTRACTOR_PORT") or os.environ.get("PORT") or "8000")
    _level = os.environ.get("EXTRACTOR_LOG_LEVEL", "warning")
    uvicorn.run(app, host=_host, port=_port, log_level=_level)
