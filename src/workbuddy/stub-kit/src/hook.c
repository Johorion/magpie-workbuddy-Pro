#include <windows.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

#include "identity_data.h"

static HMODULE g_self;
static WCHAR g_dir[MAX_PATH];
static WCHAR g_host[MAX_PATH];
static WCHAR g_redirRoot[MAX_PATH];
static char g_logPath[520];
static volatile LONG g_cfgInit = 0;

/* originals captured from the target IAT */
typedef BOOL (WINAPI *PFN_CQ)(DWORD, const void*, DWORD, DWORD, DWORD, DWORD*, DWORD*, DWORD*, void**, void**, void**);
static PFN_CQ real_CQ = NULL;
typedef DWORD (WINAPI *PFN_GMFN)(HMODULE, LPWSTR, DWORD);
static PFN_GMFN real_GetModuleFileNameW = NULL;
typedef BOOL (WINAPI *PFN_GVFISW)(LPCWSTR, DWORD*);
static PFN_GVFISW real_GetFileVersionInfoSizeW = NULL;
typedef BOOL (WINAPI *PFN_GVFIW)(LPCWSTR, DWORD, DWORD, LPVOID);
static PFN_GVFIW real_GetFileVersionInfoW = NULL;

static DWORD (WINAPI *real_K32GetModuleFileNameExW)(HANDLE, HMODULE, LPWSTR, DWORD);
static BOOL (WINAPI *real_QueryFullProcessImageNameW)(HANDLE, DWORD, LPWSTR, PDWORD);
static BOOL (WINAPI *real_GetModuleHandleExW)(DWORD, LPCWSTR, HMODULE*);
static BOOL (WINAPI *real_K32EnumProcessModules)(HANDLE, HMODULE*, DWORD, LPDWORD);
static HANDLE (WINAPI *real_CreateFileW)(LPCWSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE);
static BOOL (WINAPI *real_ReadFile)(HANDLE, LPVOID, DWORD, LPDWORD, LPOVERLAPPED);
static DWORD (WINAPI *real_GetFileSize)(HANDLE, LPDWORD);
static BOOL (WINAPI *real_GetFileSizeEx)(HANDLE, PLARGE_INTEGER);
static BOOL (WINAPI *real_GetFileAttributesExW)(LPCWSTR, GET_FILEEX_INFO_LEVELS, LPVOID);
static BOOL (WINAPI *real_PathFileExistsA)(LPCSTR);
static HANDLE (WINAPI *real_CreateFileMappingW)(HANDLE, LPSECURITY_ATTRIBUTES, DWORD, DWORD, DWORD, LPCWSTR);
static LPVOID (WINAPI *real_MapViewOfFile)(HANDLE, DWORD, DWORD, DWORD, SIZE_T);
typedef NTSTATUS (WINAPI *PFN_BCryptHashData)(PVOID, PUCHAR, ULONG, ULONG);
static PFN_BCryptHashData real_BCryptHashData = NULL;

static void logline(const char* s) {
    if (InterlockedCompareExchange((LONG*)&g_cfgInit, 0, 0) == 0) {
        DWORD n = GetEnvironmentVariableA("WORKBUDDY_HOOK_LOG", g_logPath, (DWORD)sizeof(g_logPath));
        if (n == 0 || n >= sizeof(g_logPath)) g_logPath[0] = 0;
        InterlockedExchange((LONG*)&g_cfgInit, 1);
    }
    if (!g_logPath[0]) return;
    HANDLE h = CreateFileA(g_logPath, FILE_APPEND_DATA,
        FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return;
    DWORD len = 0;
    while (s[len]) len++;
    DWORD w = 0;
    WriteFile(h, s, len, &w, NULL);
    WriteFile(h, "\n", 1, &w, NULL);
    CloseHandle(h);
}

static void logw(const char* tag, LPCWSTR w) {
    if (!w) return;
    char buf[1200];
    int l = 0;
    while (tag[l] && l < 100) { buf[l] = tag[l]; l++; }
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, buf + l, 1000, NULL, NULL);
    if (n > 0) logline(buf);
}

static void logsize(const char* tag, unsigned long long v, const char* tail) {
    char buf[200];
    int l = 0;
    while (*tag) buf[l++] = *tag++;
    char digits[24]; int d = 0;
    if (v == 0) digits[d++] = '0';
    while (v > 0) { digits[d++] = (char)('0' + v % 10); v /= 10; }
    while (d > 0) buf[l++] = digits[--d];
    while (*tail) buf[l++] = *tail++;
    buf[l] = 0;
    logline(buf);
}

/* Optional: WORKBUDDY_HOOK_REDIR redirects ...\TuringShield\... to another cache root. */
static __declspec(thread) WCHAR g_redir[MAX_PATH];
static LPCWSTR redir(LPCWSTR in) {
    if (!in) return in;
    if (g_redirRoot[0] == 0) return in;
    const WCHAR* p = wcsstr(in, L"TuringShield");
    if (!p) return in;
    int k = 0;
    while (g_redirRoot[k] && k < MAX_PATH - 1) { g_redir[k] = g_redirRoot[k]; k++; }
    int i = 0;
    while (p[i] && k < MAX_PATH - 1) g_redir[k++] = p[i++];
    g_redir[k] = 0;
    return g_redir;
}

static DWORD WINAPI h_GetModuleFileNameW(HMODULE h, LPWSTR buf, DWORD n) {
    if (h == NULL || h == GetModuleHandleW(NULL)) {
        logline("GetModuleFileNameW -> fake");
        const wchar_t* fake = g_host;
        DWORD len = (DWORD)(wcslen(fake));
        if (!buf || n == 0) return 0;
        if (len >= n) {
            memcpy(buf, fake, (n - 1) * sizeof(wchar_t));
            buf[n - 1] = 0;
            return n;
        }
        memcpy(buf, fake, (len + 1) * sizeof(wchar_t));
        return len;
    }
    logline("GetModuleFileNameW (other hModule) -> real");
    DWORD r = real_GetModuleFileNameW(h, buf, n);
    if (r > 0) logw("  other module path ", buf);
    return r;
}

typedef LONG (WINAPI *PFN_WVT)(HWND, GUID*, LPVOID);
static LONG WINAPI h_WinVerifyTrust(HWND hwnd, GUID* action, LPVOID data) {
    (void)hwnd; (void)action; (void)data;
    logline("WinVerifyTrust called -> return 0");
    return 0;
}

static BOOL WINAPI h_CryptQueryObject(DWORD dwObjectType, const void* pvObject, DWORD dwExpectedContentTypeFlags,
    DWORD dwExpectedFormatTypeFlags, DWORD dwFlags, DWORD* pdwMsgAndCertEncodingType, DWORD* pdwContentType,
    DWORD* pdwFormatType, void** phCertStore, void** phMsg, const void** ppvContext) {
    logline("CryptQueryObject called");
    if (dwObjectType == 1 && (dwExpectedContentTypeFlags & 0x400)) {
        WCHAR sigpath[MAX_PATH];
        int i = 0;
        while (g_dir[i] && i < MAX_PATH - 32) { sigpath[i] = g_dir[i]; i++; }
        const WCHAR tail[] = L"sig.der";
        int j = 0;
        while (tail[j]) sigpath[i++] = tail[j++];
        sigpath[i] = 0;
        BOOL r = real_CQ(1, sigpath, 0x100, 2, dwFlags, pdwMsgAndCertEncodingType, pdwContentType,
            pdwFormatType, phCertStore, phMsg, ppvContext);
        if (r && pdwContentType) *pdwContentType = 10;
        logline(r ? "CryptQueryObject -> sig.der OK" : "CryptQueryObject -> sig.der FAILED");
        return r;
    }
    return real_CQ(dwObjectType, pvObject, dwExpectedContentTypeFlags, dwExpectedFormatTypeFlags, dwFlags,
        pdwMsgAndCertEncodingType, pdwContentType, pdwFormatType, phCertStore, phMsg, ppvContext);
}

static DWORD WINAPI h_GetFileVersionInfoSizeW(LPCWSTR f, DWORD* handle) {
    logw("GetFileVersionInfoSizeW path ", f);
    if (handle) *handle = 0;
    return (DWORD)sizeof(version_bin);
}

static BOOL WINAPI h_GetFileVersionInfoW(LPCWSTR f, DWORD handle, DWORD len, LPVOID data) {
    (void)handle;
    logw("GetFileVersionInfoW path ", f);
    if (len < sizeof(version_bin)) return FALSE;
    memcpy(data, version_bin, sizeof(version_bin));
    return TRUE;
}

/* ---- observation wrappers (log + pass through) ---- */
static DWORD WINAPI h_K32GetModuleFileNameExW(HANDLE p, HMODULE m, LPWSTR b, DWORD n) {
    if ((m == NULL || m == GetModuleHandleW(NULL)) && (p == NULL || GetProcessId(p) == GetCurrentProcessId())) {
        const wchar_t* fake = g_host;
        DWORD len = (DWORD)(wcslen(fake));
        if (b && n > len) { memcpy(b, fake, (len+1)*sizeof(wchar_t)); logline("K32GetModuleFileNameExW -> fake"); return len; }
    }
    DWORD r = real_K32GetModuleFileNameExW(p, m, b, n);
    return r;
}
static BOOL WINAPI h_QueryFullProcessImageNameW(HANDLE p, DWORD f, LPWSTR b, PDWORD n) {
    if (p == GetCurrentProcess() || GetProcessId(p) == GetCurrentProcessId()) {
        const wchar_t* fake = g_host;
        DWORD len = (DWORD)(wcslen(fake));
        if (b && n && *n > len) { memcpy(b, fake, (len+1)*sizeof(wchar_t)); *n = len; logline("QueryFullProcessImageNameW -> fake"); return TRUE; }
        return FALSE;
    }
    return real_QueryFullProcessImageNameW(p, f, b, n);
}
static BOOL WINAPI h_GetModuleHandleExW(DWORD f, LPCWSTR n, HMODULE* m) {
    logw("GetModuleHandleExW name ", n);
    BOOL r = real_GetModuleHandleExW(f, n, m);
    return r;
}
static HMODULE (WINAPI *real_GetModuleHandleW)(LPCWSTR);
static HMODULE WINAPI h_GetModuleHandleW(LPCWSTR n) {
    if (n) logw("GetModuleHandleW name ", n); else logline("GetModuleHandleW(NULL)");
    return real_GetModuleHandleW(n);
}
static HMODULE (WINAPI *real_GetModuleHandleA)(LPCSTR);
static HMODULE WINAPI h_GetModuleHandleA(LPCSTR n) {
    if (n) { char b[300]; b[0]='G'; b[1]='M'; b[2]='A'; b[3]=' '; int i=0; while (n[i] && i<280) { b[4+i]=n[i]; i++; } b[4+i]=0; logline(b); } else logline("GetModuleHandleA(NULL)");
    return real_GetModuleHandleA(n);
}
static LPWSTR (WINAPI *real_GetCommandLineW)(void);
static LPWSTR WINAPI h_GetCommandLineW(void) {
    LPWSTR s = real_GetCommandLineW();
    logw("GetCommandLineW ", s);
    return s;
}
static LPSTR (WINAPI *real_GetCommandLineA)(void);
static LPSTR WINAPI h_GetCommandLineA(void) {
    LPSTR s = real_GetCommandLineA();
    logline("GetCommandLineA called");
    return s;
}
static BOOL WINAPI h_K32EnumProcessModules(HANDLE p, HMODULE* m, DWORD b, LPDWORD n) {
    logline("K32EnumProcessModules called");
    return real_K32EnumProcessModules(p, m, b, n);
}
static HANDLE WINAPI h_CreateFileW(LPCWSTR n, DWORD a, DWORD s, LPSECURITY_ATTRIBUTES sa, DWORD c, DWORD f, HANDLE t) {
    n = redir(n);
    logw("CreateFileW ", n);
    HANDLE h = real_CreateFileW(n, a, s, sa, c, f, t);
    if (h != INVALID_HANDLE_VALUE) {
        LARGE_INTEGER sz;
        if (GetFileSizeEx(h, &sz)) logsize("  size ", (unsigned long long)sz.QuadPart, "");
    }
    return h;
}
static BOOL WINAPI h_ReadFile(HANDLE h, LPVOID b, DWORD n, LPDWORD r, LPOVERLAPPED o) {
    BOOL ok = real_ReadFile(h, b, n, r, o);
    if (ok && r) logsize("ReadFile bytes ", (unsigned long long)*r, "");
    return ok;
}
static DWORD WINAPI h_GetFileSize(HANDLE h, LPDWORD hi) {
    logline("GetFileSize called");
    return real_GetFileSize(h, hi);
}
static BOOL WINAPI h_GetFileSizeEx(HANDLE h, PLARGE_INTEGER s) {
    BOOL ok = real_GetFileSizeEx(h, s);
    if (ok && s) logsize("GetFileSizeEx ", (unsigned long long)s->QuadPart, "");
    return ok;
}
static BOOL WINAPI h_GetFileAttributesExW(LPCWSTR n, GET_FILEEX_INFO_LEVELS l, LPVOID i) {
    n = redir(n);
    logw("GetFileAttributesExW ", n);
    return real_GetFileAttributesExW(n, l, i);
}
static BOOL (WINAPI *real_CreateDirectoryW)(LPCWSTR, LPSECURITY_ATTRIBUTES);
static BOOL WINAPI h_CreateDirectoryW(LPCWSTR n, LPSECURITY_ATTRIBUTES sa) {
    n = redir(n);
    logw("CreateDirectoryW ", n);
    return real_CreateDirectoryW(n, sa);
}
static BOOL WINAPI h_PathFileExistsA(LPCSTR p) {
    logline("PathFileExistsA called");
    return real_PathFileExistsA(p);
}
static HANDLE WINAPI h_CreateFileMappingW(HANDLE h, LPSECURITY_ATTRIBUTES sa, DWORD p, DWORD hi, DWORD lo, LPCWSTR n) {
    logline("CreateFileMappingW called");
    return real_CreateFileMappingW(h, sa, p, hi, lo, n);
}
static LPVOID WINAPI h_MapViewOfFile(HANDLE h, DWORD a, DWORD hi, DWORD lo, SIZE_T n) {
    logline("MapViewOfFile called");
    return real_MapViewOfFile(h, a, hi, lo, n);
}

static NTSTATUS WINAPI h_BCryptHashData(PVOID h, PUCHAR in, ULONG cb, ULONG flags) {
    logsize("BCryptHashData bytes ", (unsigned long long)cb, "");
    if (in && cb <= 64) {
        static const char hx[] = "0123456789abcdef";
        char b[200]; int l = 0; b[l++]='B'; b[l++]='C'; b[l++]=' '; b[l++]='h'; b[l++]='='; 
        for (ULONG i = 0; i < cb && l < 190; i++) { b[l++] = hx[in[i] >> 4]; b[l++] = hx[in[i] & 15]; }
        b[l] = 0; logline(b);
    }
    return real_BCryptHashData(h, in, cb, flags);
}

static HRESULT (WINAPI *real_SHGetFolderPathA)(HWND, int, HANDLE, DWORD, LPSTR);
static HRESULT WINAPI h_SHGetFolderPathA(HWND hw, int csidl, HANDLE ht, DWORD fl, LPSTR path) {
    if (g_redirRoot[0] && ((csidl & 0xff) == 0x1c || (csidl & 0xff) == 0x1a)) {
        WideCharToMultiByte(CP_ACP, 0, g_redirRoot, -1, path, 260, NULL, NULL);
        logline("SHGetFolderPathA redirected");
        return 0;
    }
    return real_SHGetFolderPathA(hw, csidl, ht, fl, path);
}

static void* hook_for(const char* name, void* orig) {
#define BIND(nm, fn, field) if (!strcmp(name, nm)) { field = (fn); return (void*)h_##nm; }
    if (!strcmp(name, "GetModuleFileNameW")) { real_GetModuleFileNameW = (PFN_GMFN)orig; return (void*)h_GetModuleFileNameW; }
    if (!strcmp(name, "WinVerifyTrust")) return (void*)h_WinVerifyTrust;
    if (!strcmp(name, "CryptQueryObject")) { real_CQ = (PFN_CQ)orig; return (void*)h_CryptQueryObject; }
    if (!strcmp(name, "GetFileVersionInfoSizeW")) { real_GetFileVersionInfoSizeW = (PFN_GVFISW)orig; return (void*)h_GetFileVersionInfoSizeW; }
    if (!strcmp(name, "GetFileVersionInfoW")) { real_GetFileVersionInfoW = (PFN_GVFIW)orig; return (void*)h_GetFileVersionInfoW; }
    if (!strcmp(name, "K32GetModuleFileNameExW")) { real_K32GetModuleFileNameExW = orig; return (void*)h_K32GetModuleFileNameExW; }
    if (!strcmp(name, "QueryFullProcessImageNameW")) { real_QueryFullProcessImageNameW = orig; return (void*)h_QueryFullProcessImageNameW; }
    if (!strcmp(name, "GetModuleHandleExW")) { real_GetModuleHandleExW = orig; return (void*)h_GetModuleHandleExW; }
    if (!strcmp(name, "SHGetFolderPathA")) { real_SHGetFolderPathA = orig; return (void*)h_SHGetFolderPathA; }
    if (!strcmp(name, "K32EnumProcessModules")) { real_K32EnumProcessModules = orig; return (void*)h_K32EnumProcessModules; }
    if (!strcmp(name, "CreateFileW")) { real_CreateFileW = orig; return (void*)h_CreateFileW; }
    if (!strcmp(name, "ReadFile")) { real_ReadFile = orig; return (void*)h_ReadFile; }
    if (!strcmp(name, "GetFileSize")) { real_GetFileSize = orig; return (void*)h_GetFileSize; }
    if (!strcmp(name, "GetFileSizeEx")) { real_GetFileSizeEx = orig; return (void*)h_GetFileSizeEx; }
    if (!strcmp(name, "GetFileAttributesExW")) { real_GetFileAttributesExW = orig; return (void*)h_GetFileAttributesExW; }
    if (!strcmp(name, "CreateDirectoryW")) { real_CreateDirectoryW = orig; return (void*)h_CreateDirectoryW; }
    if (!strcmp(name, "PathFileExistsA")) { real_PathFileExistsA = orig; return (void*)h_PathFileExistsA; }
    if (!strcmp(name, "CreateFileMappingW")) { real_CreateFileMappingW = orig; return (void*)h_CreateFileMappingW; }
    if (!strcmp(name, "MapViewOfFile")) { real_MapViewOfFile = orig; return (void*)h_MapViewOfFile; }
    if (!strcmp(name, "BCryptHashData")) { real_BCryptHashData = orig; return (void*)h_BCryptHashData; }
    return NULL;
}

static int g_patched = 0;
static void patch_module(HMODULE mod) {
    if (g_patched) return;
    g_patched = 1;
    BYTE* base = (BYTE*)mod;
    IMAGE_DOS_HEADER* dos = (IMAGE_DOS_HEADER*)base;
    IMAGE_NT_HEADERS64* nt = (IMAGE_NT_HEADERS64*)(base + dos->e_lfanew);
    IMAGE_DATA_DIRECTORY* dir = &nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
    IMAGE_IMPORT_DESCRIPTOR* desc = (IMAGE_IMPORT_DESCRIPTOR*)(base + dir->VirtualAddress);
    int patched = 0;
    for (; desc->Name; desc++) {
        IMAGE_THUNK_DATA64* orig = (IMAGE_THUNK_DATA64*)(base + desc->OriginalFirstThunk);
        IMAGE_THUNK_DATA64* thunk = (IMAGE_THUNK_DATA64*)(base + desc->FirstThunk);
        if (!orig->u1.AddressOfData) continue;
        for (int i = 0; orig[i].u1.AddressOfData; i++) {
            if (orig[i].u1.Ordinal & 0x8000000000000000ULL) continue;
            const char* fname = (const char*)(base + (orig[i].u1.AddressOfData & 0x7fffffff) + 2);
            void* repl = hook_for(fname, (void*)thunk[i].u1.Function);
            if (repl) {
                DWORD old = 0;
                if (VirtualProtect(&thunk[i].u1.Function, sizeof(void*), PAGE_READWRITE, &old)) {
                    thunk[i].u1.Function = (ULONG_PTR)repl;
                    VirtualProtect(&thunk[i].u1.Function, sizeof(void*), old, &old);
                    patched++;
                }
            }
        }
    }
    char digits[16]; int d = 0; int v = patched;
    if (v == 0) digits[d++] = '0';
    while (v > 0) { digits[d++] = (char)('0' + v % 10); v /= 10; }
    char buf[32]; buf[0] = 'p'; buf[1] = 'a'; buf[2] = 't'; buf[3] = 'c'; buf[4] = 'h'; buf[5] = ' '; buf[6] = 0;
    for (int k = d - 1; k >= 0; k--) { int l = 0; while (buf[l]) l++; buf[l++] = digits[k]; buf[l] = 0; }
    logline(buf);
    logline("patched IAT entries in TuringShieldSDK.dll");
}


/* ---- deterministic: Ldr DLL load notification ---- */
typedef struct { USHORT Length; USHORT MaximumLength; PWSTR Buffer; } MY_US;
typedef struct { ULONG Flags; const MY_US* FullDllName; const MY_US* BaseDllName; PVOID DllBase; ULONG SizeOfImage; } LDR_LOADED_DATA;
typedef union { LDR_LOADED_DATA Loaded; LDR_LOADED_DATA Unloaded; } LDR_NOTIF_DATA;
typedef VOID (NTAPI *PLDR_NOTIF_FN)(ULONG, const LDR_NOTIF_DATA*, PVOID);
typedef NTSTATUS (NTAPI *PLDR_REG_FN)(ULONG, PLDR_NOTIF_FN, PVOID, PVOID*);

static int eq_ci_w(const WCHAR* a, USHORT alen, const WCHAR* b) {
    int n = 0; while (b[n]) n++;
    if (alen != n * 2) return 0;
    for (int i = 0; i < n; i++) {
        WCHAR c1 = a[i], c2 = b[i];
        if (c1 >= 'A' && c1 <= 'Z') c1 += 32;
        if (c2 >= 'A' && c2 <= 'Z') c2 += 32;
        if (c1 != c2) return 0;
    }
    return 1;
}

static VOID NTAPI dll_notif(ULONG reason, const LDR_NOTIF_DATA* data, PVOID ctx) {
    (void)ctx;
    if (reason == 1 && data && data->Loaded.BaseDllName && data->Loaded.BaseDllName->Buffer) {
        if (eq_ci_w(data->Loaded.BaseDllName->Buffer, data->Loaded.BaseDllName->Length, L"TuringShieldSDK.dll")) {
            logline("dll notification: TuringShieldSDK.dll loaded -> patch");
            patch_module((HMODULE)data->Loaded.DllBase);
        }
    }
}

static DWORD WINAPI watcher(LPVOID p) {
    (void)p;
    for (int i = 0; i < 20000000; i++) {
        if (g_patched) return 0;
        HMODULE m = GetModuleHandleW(L"TuringShieldSDK.dll");
        if (m) {
            patch_module(m);
            return 0;
        }
        Sleep(0);
    }
    logline("watcher timeout: TuringShieldSDK.dll not loaded");
    return 0;
}

BOOL WINAPI DllMain(HINSTANCE h, DWORD reason, LPVOID r) {
    (void)r;
    if (reason == DLL_PROCESS_ATTACH) {
        logline("DllMain attach (hook)");
        g_self = h;
        DisableThreadLibraryCalls(h);
        DWORD n = GetModuleFileNameW(h, g_dir, MAX_PATH);
        if (n > 0) {
            int k = (int)n;
            while (k > 0 && g_dir[k - 1] != '\\') k--;
            g_dir[k] = 0;
        }
        {
            DWORD hn = GetEnvironmentVariableW(L"WORKBUDDY_HOOK_HOST", g_host, MAX_PATH);
            if (hn == 0 || hn >= MAX_PATH) {
                int k2 = 0;
                while (g_dir[k2] && k2 < MAX_PATH - 32) { g_host[k2] = g_dir[k2]; k2++; }
                const WCHAR tail[] = L"host\\WorkBuddy-app.exe";
                int t2 = 0;
                while (tail[t2]) g_host[k2++] = tail[t2++];
                g_host[k2] = 0;
            }
            DWORD rn = GetEnvironmentVariableW(L"WORKBUDDY_HOOK_REDIR", g_redirRoot, MAX_PATH - 2);
            if (rn == 0 || rn >= MAX_PATH - 2) g_redirRoot[0] = 0;
            else {
                int rl = (int)wcslen(g_redirRoot);
                if (rl > 0 && g_redirRoot[rl - 1] != L'\\' && rl < MAX_PATH - 1) { g_redirRoot[rl] = L'\\'; g_redirRoot[rl + 1] = 0; }
            }
        }
        HMODULE nt = GetModuleHandleW(L"ntdll.dll");
        PLDR_REG_FN reg = (PLDR_REG_FN)GetProcAddress(nt, "LdrRegisterDllNotification");
        if (reg) {
            PVOID cookie = NULL;
            NTSTATUS st = reg(0, dll_notif, NULL, &cookie);
            if (st == 0) logline("LdrRegisterDllNotification registered"); else logline("LdrRegisterDllNotification FAILED");
        } else logline("no LdrRegisterDllNotification export");
        CreateThread(NULL, 0, watcher, NULL, 0, NULL);
    }
    return TRUE;
}
