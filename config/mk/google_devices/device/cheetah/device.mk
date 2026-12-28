$(call inherit-product, vendor/adevtool/config/mk/google_devices/platform/gs201/product-common.mk)

TARGET_KERNEL_DIR ?= device/google/pixel-kernels/6.18/grapheneos/pantah
TARGET_BOARD_KERNEL_HEADERS ?= $(RELEASE_KERNEL_CHEETAH_DIR)/kernel-headers



include vendor/adevtool/config/mk/google_devices/platform/gs201/device.mk
