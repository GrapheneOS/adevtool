include vendor/adevtool/config/mk/google_devices/common/device-common.mk

include vendor/adevtool/config/mk/common/virtual-ab-lz4.mk

PRODUCT_BUILD_VENDOR_KERNEL_BOOT_IMAGE := true

$(call inherit-product, $(SRC_TARGET_DIR)/product/core_64_bit_only.mk)
