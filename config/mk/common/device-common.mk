AB_OTA_POSTINSTALL_CONFIG += \
	RUN_POSTINSTALL_system=true \
	POSTINSTALL_PATH_system=system/bin/otapreopt_script \
	POSTINSTALL_OPTIONAL_system=true

# Run f2fs GC on userdata after an update is installed, as stock Pixel OTAs do. It reduces the time
# that the checkpoint=disable mount of userdata may take during the first boot into the update.
# POSTINSTALL_PATH_vendor is set per platform.
AB_OTA_POSTINSTALL_CONFIG += \
	RUN_POSTINSTALL_vendor=true \
	POSTINSTALL_OPTIONAL_vendor=true

# Enforce the Product interface
PRODUCT_PRODUCT_VNDK_VERSION := current
PRODUCT_ENFORCE_PRODUCT_PARTITION_INTERFACE := true

TARGET_USES_VULKAN = true

# For creating dtbo image
PRODUCT_HOST_PACKAGES += \
	mkdtimg

# Enable project quotas and casefolding for emulated storage without sdcardfs
$(call inherit-product, $(SRC_TARGET_DIR)/product/emulated_storage.mk)

# Enforce generic ramdisk allow list
$(call inherit-product, $(SRC_TARGET_DIR)/product/generic_ramdisk.mk)

PRODUCT_CHARACTERISTICS := nosdcard

PRODUCT_USE_DYNAMIC_PARTITIONS := true

SIM_COUNT := 2

# Android Virtualization Framework
$(call inherit-product, packages/modules/Virtualization/apex/product_packages.mk)
PRODUCT_BUILD_PVMFW_IMAGE := true

ifneq ($(BOARD_WITHOUT_RADIO),true)
    PRODUCT_PACKAGES += CarrierConfig2 GosTelephonyProviderOverlay GosTelephonyOverlay
endif
