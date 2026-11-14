"""P0-A row 20 and §6: is a generic-password item with this service present, read for attributes only?

SecItemCopyMatching with kSecReturnAttributes and never kSecReturnData, so no secret is read.
Exit 0 found, 1 not found, 2 any other status (the OSStatus goes to stderr), 3 a usage error.

    keychain-probe.py --service <name> [--keychain <path>]
    keychain-probe.py --self-check      loads the framework and exits 0
"""
import ctypes
import ctypes.util
import sys

sec = ctypes.CDLL(ctypes.util.find_library("Security"))
cf = ctypes.CDLL(ctypes.util.find_library("CoreFoundation"))
if "--self-check" in sys.argv:
    sys.exit(0)

args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
if "--service" not in args:
    print(__doc__, file=sys.stderr)
    sys.exit(3)

void_p = ctypes.c_void_p
cf.CFStringCreateWithCString.restype = void_p
cf.CFStringCreateWithCString.argtypes = [void_p, ctypes.c_char_p, ctypes.c_uint32]
cf.CFDictionaryCreate.restype = void_p
cf.CFDictionaryCreate.argtypes = [void_p, ctypes.POINTER(void_p), ctypes.POINTER(void_p), ctypes.c_long, void_p, void_p]
cf.CFArrayCreate.restype = void_p
cf.CFArrayCreate.argtypes = [void_p, ctypes.POINTER(void_p), ctypes.c_long, void_p]
sec.SecItemCopyMatching.restype = ctypes.c_int32
sec.SecItemCopyMatching.argtypes = [void_p, ctypes.POINTER(void_p)]
sec.SecKeychainOpen.restype = ctypes.c_int32
sec.SecKeychainOpen.argtypes = [ctypes.c_char_p, ctypes.POINTER(void_p)]


def const(lib, name):
    return void_p.in_dll(lib, name).value


def cfstr(s):
    return cf.CFStringCreateWithCString(None, s.encode(), 0x08000100)


keys = [const(sec, "kSecClass"), const(sec, "kSecAttrService"), const(sec, "kSecReturnAttributes"), const(sec, "kSecMatchLimit")]
values = [const(sec, "kSecClassGenericPassword"), cfstr(args["--service"]), const(cf, "kCFBooleanTrue"), const(sec, "kSecMatchLimitOne")]
if "--keychain" in args:
    kc = void_p()
    status = sec.SecKeychainOpen(args["--keychain"].encode(), ctypes.byref(kc))
    if status != 0:
        print(f"SecKeychainOpen {status}", file=sys.stderr)
        sys.exit(2)
    arr = (void_p * 1)(kc)
    keys.append(const(sec, "kSecMatchSearchList"))
    values.append(cf.CFArrayCreate(None, arr, 1, ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeArrayCallBacks"))))
n = len(keys)
query = cf.CFDictionaryCreate(None, (void_p * n)(*keys), (void_p * n)(*values), n, ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeDictionaryKeyCallBacks")), ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeDictionaryValueCallBacks")))
out = void_p()
status = sec.SecItemCopyMatching(query, ctypes.byref(out))
if status == 0:
    sys.exit(0)
if status == -25300:
    sys.exit(1)
print(f"SecItemCopyMatching {status}", file=sys.stderr)
sys.exit(2)
