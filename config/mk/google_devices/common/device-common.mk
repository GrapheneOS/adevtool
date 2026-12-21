PRODUCT_SOONG_ONLY := true

include vendor/adevtool/config/mk/common/device-common.mk

# Set Vendor SPL to match platform
VENDOR_SECURITY_PATCH = $(PLATFORM_SECURITY_PATCH)

# Set boot SPL
BOOT_SECURITY_PATCH = $(PLATFORM_SECURITY_PATCH)

LOCAL_KERNEL := $(TARGET_KERNEL_DIR)/Image.lz4

# Init files
PRODUCT_COPY_FILES += \
	$(LOCAL_KERNEL):kernel

# Insmod config files
PRODUCT_COPY_FILES += \
	$(call find-copy-subdir-files,init.insmod.*.cfg,$(TARGET_KERNEL_DIR),$(TARGET_COPY_OUT_VENDOR_DLKM)/etc)

WIFI_PRIV_CMD_UPDATE_MBO_CELL_STATUS := enabled

# Trusty (KM, GK, Storage)
$(call inherit-product, system/core/trusty/trusty-storage.mk)
$(call inherit-product, system/core/trusty/trusty-base.mk)

PRODUCT_COPY_FILES += \
      vendor/adevtool/config/mk/google_devices/common/init.pixel.grapheneos.rc:$(TARGET_COPY_OUT_VENDOR)/etc/init/init.pixel.grapheneos.rc

# lynx uses Qualcomm wlan.ko, and tangorpro uses synadhd.ko. This helper only
# drives the Broadcom DHD induce_error iovar used by the other Pixel Wi-Fi drivers.
ifeq ($(filter lynx tangorpro,$(TARGET_PRODUCT)),)
    PRODUCT_PACKAGES_DEBUG += gos-dhdutil
endif

PRODUCT_PACKAGES += restrict-pixel-health-association

PRODUCT_PRODUCT_PROPERTIES += persist.vendor.intelligence=off
