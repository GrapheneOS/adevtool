$(call inherit-product, vendor/adevtool/config/mk/common/product-common.mk)

include vendor/adevtool/config/mk/common/device-common.mk
include vendor/adevtool/config/mk/common/virtual-ab-lz4.mk

TARGET_BOARD_PLATFORM := art
PRODUCT_NO_BIONIC_PAGE_SIZE_MACRO := true
PRODUCT_SOONG_ONLY := true

AB_OTA_POSTINSTALL_CONFIG += FILESYSTEM_TYPE_system=erofs FILESYSTEM_TYPE_vendor=erofs \
	POSTINSTALL_PATH_vendor=bin/checkpoint_gc

VENDOR_SECURITY_PATCH := 2026-11-01
ifeq ($(USE_STOCK_KERNEL),true)
BOOT_SECURITY_PATCH := $(VENDOR_SECURITY_PATCH)
else
BOOT_SECURITY_PATCH := 2026-12-01
endif

TARGET_KERNEL_DIR ?= device/moto/wukong-kernels/6.18/grapheneos/wukong
PRODUCT_COPY_FILES += $(TARGET_KERNEL_DIR)/Image:kernel
# Soong uses BOARD_VENDOR_RAMDISK_RECOVERY_KERNEL_MODULES_LOAD only for a dlkm ramdisk fragment.
PRODUCT_COPY_FILES += $(TARGET_KERNEL_DIR)/vendor_boot/modules.load.recovery:$(TARGET_COPY_OUT_VENDOR_RAMDISK)/lib/modules/modules.load.recovery
PRODUCT_COPY_FILES += vendor/adevtool/config/mk/moto/device/wukong/init.wukong.mte.rc:$(TARGET_COPY_OUT_SYSTEM)/etc/init/init.wukong.mte.rc

ifneq ($(USE_STOCK_KERNEL),true)
# USB-C port security needs the port controls of the GrapheneOS kernel.
PRODUCT_PACKAGES += GosWukongUsbPortSecurityOverlay
PRODUCT_COPY_FILES += vendor/adevtool/config/mk/moto/device/wukong/init.wukong.usb-port-security.rc:$(TARGET_COPY_OUT_VENDOR)/etc/init/init.wukong.usb-port-security.rc
endif

# Mount points on /vendor
PRODUCT_PACKAGES += $(addprefix wukong_mount_point_,\
	bt_firmware dcp_firmware dsp firmware_mnt fsg soccp_firmware vm-system)

PRODUCT_PACKAGES += GosWukongDisplayOverlay GosWukongSatelliteOverlay GosWukongSystemUIOverlay GosWukongTelephonyOverlay
PRODUCT_PACKAGES += wukong-moto-perf-compat

# The default parser discards the modem's voice session ID and call state.
PRODUCT_PACKAGES += android.hardware.audio.parameter_parser.example_service libwukong_audio_parameter_parser
PRODUCT_SYSTEM_EXT_PROPERTIES += ro.audio.ihaladaptervendorextension_libname=libwukong_audio_parameter_parser.so

# dex_import cannot describe the shared library dependency added by
# moto-core_services.xml. ART would reject an odex built without it.
$(call add-product-dex-preopt-module-config,moto-core_services,disable)

# These private resource IDs are referenced directly by Qualcomm's APKs.
# Only a build-time overlay can add their missing framework definitions.
PRODUCT_PACKAGE_OVERLAYS += vendor/adevtool/config/mk/moto/device/wukong/overlay
PRODUCT_ENFORCE_RRO_EXCLUDED_OVERLAYS += vendor/adevtool/config/mk/moto/device/wukong/overlay/frameworks/base/core/res
