// SPDX-License-Identifier: Apache-2.0

#define LOG_TAG "WukongAudioParser"

#include <android/binder_auto_utils.h>
#include <android/binder_manager.h>
#include <dlfcn.h>
#include <log/log.h>

// AOSP's parameter parser service falls back to its built-in parser on error.
extern "C" __attribute__((visibility("default"))) int createIHalAdapterVendorExtension() {
    // The registered Binder object calls into this library for its entire lifetime.
    static void* const library = dlopen("libaudiohalvendorextn.so", RTLD_NOW | RTLD_LOCAL);
    if (!library) {
        ALOGE("Failed to load Qualcomm audio parser: %s", dlerror());
        return STATUS_NO_INIT;
    }
    auto registerInterface = reinterpret_cast<void (*)()>(dlsym(library, "registerInterface"));
    if (!registerInterface) {
        ALOGE("Missing Qualcomm audio registration entry point: %s", dlerror());
        return STATUS_NO_INIT;
    }

    // Qualcomm's entry point returns void. Check registration without waiting
    // for the service that this process is responsible for starting.
    registerInterface();
    ndk::SpAIBinder parser(AServiceManager_checkService(
            "android.media.audio.IHalAdapterVendorExtension/default"));
    return parser.get() ? STATUS_OK : STATUS_NO_INIT;
}
