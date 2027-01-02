#include <windows.h>
#include <stdio.h>

int wmain(int argc, wchar_t** argv) {
    if (argc < 3) {
        fwprintf(stderr, L"usage: inject.exe <dll> <exe> [args...]\n");
        return 2;
    }
    const wchar_t* dll = argv[1];
    wchar_t cmd[4096];
    int pos = 0;
    for (int i = 2; i < argc; i++) {
        if (i > 2) cmd[pos++] = L' ';
        cmd[pos++] = L'"';
        for (const wchar_t* p = argv[i]; *p && pos < 4080; p++) cmd[pos++] = *p;
        cmd[pos++] = L'"';
    }
    cmd[pos] = 0;
    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    if (!CreateProcessW(NULL, cmd, NULL, NULL, TRUE, CREATE_SUSPENDED, NULL, NULL, &si, &pi)) {
        fwprintf(stderr, L"CreateProcess failed: %lu\n", GetLastError());
        return 1;
    }
    SIZE_T sz = (wcslen(dll) + 1) * sizeof(wchar_t);
    LPVOID remote = VirtualAllocEx(pi.hProcess, NULL, sz, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remote) { fwprintf(stderr, L"VirtualAllocEx failed\n"); TerminateProcess(pi.hProcess, 3); return 1; }
    if (!WriteProcessMemory(pi.hProcess, remote, dll, sz, NULL)) {
        fwprintf(stderr, L"WriteProcessMemory failed\n"); TerminateProcess(pi.hProcess, 3); return 1;
    }
    LPTHREAD_START_ROUTINE load = (LPTHREAD_START_ROUTINE)GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "LoadLibraryW");
    HANDLE th = CreateRemoteThread(pi.hProcess, NULL, 0, load, remote, 0, NULL);
    if (!th) { fwprintf(stderr, L"CreateRemoteThread failed: %lu\n", GetLastError()); TerminateProcess(pi.hProcess, 3); return 1; }
    WaitForSingleObject(th, INFINITE);
    CloseHandle(th);
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 0;
    GetExitCodeProcess(pi.hProcess, &code);
    return (int)code;
}
