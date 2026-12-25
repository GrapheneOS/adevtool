TARGET_BOARD_PLATFORM := zumapro

include vendor/adevtool/config/mk/google_devices/common/device-common-gs201-plus.mk

PRODUCT_SOONG_NAMESPACES += vendor/adevtool/config/mk/google_devices/platform/zumapro

AB_OTA_POSTINSTALL_CONFIG += FILESYSTEM_TYPE_system=ext4 FILESYSTEM_TYPE_vendor=ext4 \
	POSTINSTALL_PATH_vendor=bin/checkpoint_gc

TRUSTY_KEYMINT_IMPL := rust

PRODUCT_PACKAGES += GosOverlay

PRODUCT_PACKAGES += libcurl.vendor

PRODUCT_PACKAGES += init.zumapro.grapheneos.rc

PRODUCT_CHECK_VENDOR_SEAPP_VIOLATIONS := true
PRODUCT_CHECK_DEV_TYPE_VIOLATIONS := true

PRODUCT_NO_BIONIC_PAGE_SIZE_MACRO := true
