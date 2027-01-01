$(call inherit-product, vendor/adevtool/config/mk/google_devices/platform/zuma/product-common.mk)

TARGET_KERNEL_DIR ?= device/google/pixel-kernels/6.18/grapheneos/akita
TARGET_BOARD_KERNEL_HEADERS ?= $(RELEASE_KERNEL_AKITA_DIR)/kernel-headers

PRODUCT_PACKAGES += GosAkitaOverlay

PRODUCT_PACKAGES += libcurl.vendor

include vendor/adevtool/config/mk/google_devices/platform/zuma/device.mk
