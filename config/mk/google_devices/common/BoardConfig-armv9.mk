include vendor/adevtool/config/mk/common/BoardConfig-armv9.mk

TARGET_CPU_VARIANT := cortex-a76

BOARD_KERNEL_CMDLINE += bootloader.pixel.MTE_FORCE_ON

# enable synchronous kernel MTE
BOARD_KERNEL_CMDLINE += kasan.fault=panic
