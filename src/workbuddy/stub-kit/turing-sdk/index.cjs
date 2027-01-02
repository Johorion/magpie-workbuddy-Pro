'use strict';

const path = require('node:path');

let binding;
let loadError;

const supportedPlatform = process.platform === 'darwin' || process.platform === 'win32';

if (supportedPlatform) {
    try {
        // eslint-disable-next-line node/no-missing-require
        binding = require(path.join(__dirname, 'build', 'Release', 'turing_sdk.node'));
    } catch (error) {
        loadError = error;
        binding = null;
    }
} else {
    binding = null;
}

function isSupported() {
    return supportedPlatform && binding != null;
}

function getLoadError() {
    return loadError ? String(loadError.message || loadError) : null;
}

function requireBinding() {
    if (!binding) {
        throw new Error(`Turing SDK native binding unavailable: ${getLoadError() || `unsupported platform ${process.platform}`}`);
    }
    return binding;
}

module.exports = {
    isSupported,
    getLoadError,
    // 透传全部参数而不是逐个列举：原生 configure 的参数会随 SDK 变体增加（如海外 macOS 的
    // tmfServerUrl），这里一旦漏转，海外 SDK 拿不到 TMF 地址，standardService 直接返回 nil。
    configure(...args) {
        return requireBinding().configure(...args);
    },
    fetchDeviceToken(options) {
        return requireBinding().fetchDeviceToken(options);
    },
};
