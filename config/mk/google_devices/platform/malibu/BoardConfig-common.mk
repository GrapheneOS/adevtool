include build/make/target/board/BoardConfigMainlineCommon.mk
include build/make/target/board/BoardConfigPixelCommon.mk

include vendor/adevtool/config/mk/google_devices/common/BoardConfig-armv9.mk

include vendor/adevtool/config/mk/google_devices/common/BoardConfig-common-gs201-plus.mk

BOARD_VENDOR_SEPOLICY_DIRS += vendor/adevtool/config/mk/google_devices/platform/malibu/sepolicy/vendor

ifneq ($(ADEVTOOL_STATE_COLLECTION),true)
BOARD_VENDOR_SEPOLICY_DIRS += vendor/adevtool/config/mk/google_devices/platform/malibu/sepolicy/imsmediahaldaemon/vendor
endif

SYSTEM_EXT_PUBLIC_SEPOLICY_DIRS += vendor/adevtool/config/mk/google_devices/platform/malibu/sepolicy/system_ext/public
SYSTEM_EXT_PRIVATE_SEPOLICY_DIRS += vendor/adevtool/config/mk/google_devices/platform/malibu/sepolicy/system_ext/private
