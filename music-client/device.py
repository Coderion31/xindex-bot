"""Windows user-bound local storage for the Telegram client."""
import ctypes
import hashlib
import json
import os
import secrets
from ctypes import wintypes
from pathlib import Path


STORE = Path(os.environ["LOCALAPPDATA"]) / "XindexMusic"
crypt = ctypes.WinDLL("crypt32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def transform(data, operation):
    buf = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.addressof(buf))
    result = Blob()
    if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        kernel.LocalFree(ctypes.c_void_p(result.data))


def save(name, value):
    STORE.mkdir(exist_ok=True, parents=True)
    data = transform(json.dumps(value).encode(), crypt.CryptProtectData)
    temp = STORE / (name + ".tmp")
    temp.write_bytes(data)
    os.replace(temp, STORE / name)


def read(name):
    path = STORE / name
    if not path.exists():
        return None
    return json.loads(transform(path.read_bytes(), crypt.CryptUnprotectData))


def device_key():
    if not (STORE / "device.bin").exists():
        save("device.bin", secrets.token_hex(32))
    return read("device.bin")


def fingerprint():
    return hashlib.sha256(device_key().encode()).hexdigest()


if __name__ == "__main__":
    print(fingerprint())
