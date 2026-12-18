include build/make/target/board/BoardConfigMainlineCommon.mk
include vendor/adevtool/config/mk/common/BoardConfig-armv9.mk
include vendor/adevtool/config/mk/common/BoardConfig-common.mk

TARGET_CPU_VARIANT := oryon

# The qmipriod types come from the generated vendor policy.
ifneq ($(ADEVTOOL_STATE_COLLECTION),true)
BOARD_VENDOR_SEPOLICY_DIRS += vendor/adevtool/config/mk/moto/device/wukong/sepolicy/vendor
SYSTEM_EXT_PRIVATE_SEPOLICY_DIRS += vendor/adevtool/config/mk/moto/device/wukong/sepolicy/system_ext/private
endif

BOARD_WLAN_DEVICE := qcwcn
BOARD_WPA_SUPPLICANT_DRIVER := NL80211
BOARD_WPA_SUPPLICANT_PRIVATE_LIB := //hardware/qcom/wlan/wcn8850/qcwcn/wpa_supplicant_8_lib:lib_driver_cmd_qcwcn
BOARD_WPA_SUPPLICANT_PRIVATE_LIB_EVENT := true
$(call soong_config_set_bool,wpa_supplicant_8,use_private_driver_cmd,true)
$(call soong_config_set_bool,wpa_supplicant_8,notify_wifi_station,true)
WIFI_FEATURE_SUPPLICANT_11AX := true
WIFI_FEATURE_SUPPLICANT_11BE := true
WIFI_HIDL_UNIFIED_SUPPLICANT_SERVICE_RC_ENTRY := true

# Fastboot reports wukong as the product. Stock ro.product.board is the SoC name (art).
TARGET_BOARD_INFO_FILE := vendor/adevtool/config/mk/moto/device/wukong/android-info.txt
# Motorola's bootloader requires contiguous, padded metadata copies. Use the
# built super.img instead of letting fastboot synthesize one from super_empty.img.
TARGET_BOARD_FASTBOOT_INFO_FILE := vendor/adevtool/config/mk/moto/device/wukong/fastboot-info.txt
BOARD_BUILD_SUPER_IMAGE_BY_DEFAULT := true
BOARD_SUPER_IMAGE_IN_UPDATE_PACKAGE := true

BOARD_INCLUDE_RECOVERY_RAMDISK_IN_VENDOR_BOOT := true
BOARD_KERNEL_BASE := 0x00000000
BOARD_KERNEL_PAGESIZE := 4096
ifneq ($(USE_STOCK_KERNEL),true)
BOARD_KERNEL_CMDLINE += ufshcd_core.uic_cmd_timeout=2000
BOARD_KERNEL_CMDLINE += kasan.fault=panic
ifeq ($(TARGET_BUILD_VARIANT),user)
# Override no_hash_pointers in the debug prebuilt's embedded command line.
BOARD_KERNEL_CMDLINE += hash_pointers=always
endif
endif

AB_OTA_PARTITIONS += boot dtbo init_boot odm product pvmfw system system_dlkm system_ext vbmeta vendor vendor_boot vendor_dlkm

# Same as stock. The default is sha1 in Make-based builds and sha256 in Soong-only builds.
BOARD_AVB_ODM_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256
BOARD_AVB_PRODUCT_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256
BOARD_AVB_SYSTEM_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256
BOARD_AVB_SYSTEM_DLKM_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256
BOARD_AVB_SYSTEM_EXT_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256
BOARD_AVB_VENDOR_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256
BOARD_AVB_VENDOR_DLKM_ADD_HASHTREE_FOOTER_ARGS += --hash_algorithm sha256

# The stock load lists have duplicate modules. Make removes them, Soong doesn't.
wukong_module_load_list = $(strip $(shell awk '!seen[$$0]++' $(TARGET_KERNEL_DIR)/$(1)/modules.load))

BOARD_DO_NOT_STRIP_SYSTEM_MODULES := true
BOARD_SYSTEM_KERNEL_MODULES := $(wildcard $(TARGET_KERNEL_DIR)/system_dlkm/*.ko)
BOARD_SYSTEM_KERNEL_MODULES_BLOCKLIST_FILE := $(TARGET_KERNEL_DIR)/vendor_dlkm/system_dlkm.modules.blocklist

BOARD_VENDOR_RAMDISK_KERNEL_MODULES := $(wildcard $(TARGET_KERNEL_DIR)/vendor_boot/*.ko)
BOARD_VENDOR_RAMDISK_KERNEL_MODULES_LOAD := $(call wukong_module_load_list,vendor_boot)
BOARD_VENDOR_RAMDISK_KERNEL_MODULES_BLOCKLIST_FILE := $(TARGET_KERNEL_DIR)/vendor_boot/modules.blocklist

BOARD_VENDOR_KERNEL_MODULES := $(wildcard $(TARGET_KERNEL_DIR)/vendor_dlkm/*.ko)
BOARD_VENDOR_KERNEL_MODULES_LOAD := $(call wukong_module_load_list,vendor_dlkm)
BOARD_VENDOR_KERNEL_MODULES_BLOCKLIST_FILE := $(TARGET_KERNEL_DIR)/vendor_dlkm/modules.blocklist
