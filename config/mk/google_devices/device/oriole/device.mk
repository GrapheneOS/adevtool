$(call inherit-product, vendor/adevtool/config/mk/google_devices/platform/gs101/product-common.mk)

TARGET_KERNEL_DIR ?= device/google/pixel-kernels/6.18/grapheneos/raviole
TARGET_BOARD_KERNEL_HEADERS ?= $(RELEASE_KERNEL_ORIOLE_DIR)/kernel-headers

include vendor/adevtool/config/mk/google_devices/platform/gs101/device.mk

PRODUCT_RELEASE_CONFIG_MAPS += vendor/adevtool/config/mk/google_devices/device/raviole/release/release_config_map.textproto
