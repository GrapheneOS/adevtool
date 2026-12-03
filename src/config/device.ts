// Breaks build with import, needed for structuredClone definition
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
///<reference path="../util/jstypes.d.ts" />

import { Flags } from '@oclif/core'
import assert from 'assert'
import path from 'path'

import { ApkProcessorResult } from '../processor/apk-processor'
import { DisassembledSepolicy } from '../processor/sepolicy'
import { loadAndMergeConfig } from './config-loader'
import { FilterMode, Filters, SerializedFilters } from './filters'
import { DEVICE_CONFIG_DIR } from './paths'

export enum ConfigType {
  Device = 'device',
  DeviceList = 'device-list',
}

export enum FsType {
  EXT4 = 'ext4',
  EROFS = 'erofs',
}

export interface DisplaySize {
  width: number
  height: number
}

// A carrier_info row in the Pixel modem's vendor/firmware/carrierconfig/cfg.db.
// These fields use the Pixel-specific database schema, not Android CarrierConfig.
export interface PixelModemCarrierInfoOverride {
  // Diagnostic label only, not a database column.
  name: string
  // Existing carrier ID in the Pixel modem database, not an Android carrier ID.
  carrier_id: number
  mccmnc: string
  imsi_prefix_xpattern: string
  spn: string
  gid1: string
  gid2: string
}

// Scope whose flags are installed in the system DeviceConfig store.
export const DEVICE_CONFIG_GLOBAL_SCOPE = 'global'

export interface DeviceConfigNamespace {
  /**
   * Names of the flags that each scope receives. A scope is `global` or the package name of the
   * one app that reads the flags. To support another app, add its package ID to
   * `LocalDeviceConfig#getPackageName` in `packages/modules/ConfigInfrastructure`.
   */
  flags: Record<string, string[]>
  /**
   * For some namespaces, Play services sends the version code of another package with the request.
   * deviceconfig-flags/namespace_list.textproto names that package, and adevtool reads its version
   * from the unpacked factory image.
   * - absent: find the APK or APEX of the package in the image
   * - path pattern: look there before reading every app
   * - null: request the namespace by name alone
   */
  version_apk?: string | null
  /** Replaces the package from the namespace list. */
  version_package?: string
}

export interface DeviceConfig {
  // Required
  device: {
    name: string
    platform: string
    vendor: string
    build_id: string
    is_beta_build_id: boolean
    backport_build_id: string | undefined
    is_beta_backport_build_id: boolean
    backport_bootloader_firmware: boolean
    backport_radio_firmware: boolean
    prev_build_id: string
    has_cellular: boolean
    // ignored when undefined
    platform_security_patch_level_override?: string
    odm_skus: string[]
    // This information is required to make a GMS checkin. For some devices, these values are only
    // in the kernel / online specs, so not easily parsable from unpacked factory image.
    // stable_display_size is the value returned by DisplayManager.getStableDisplaySize().
    // DisplayManagerService.loadStableDisplayValuesLocked() loads it from persisted state or the
    // framework stable-display resource defaults. GmsCore derives smallest_screen_width_dp and
    // screen_layout_legacy from Resources.Configuration rather than this API. For foldables, use
    // the unfolded/stable display size here; folded checkin captures can differ because
    // Resources.Configuration reports the current folded display.
    stable_display_size?: DisplaySize
    outer_display_size?: DisplaySize
    gservices_flags_inclusions: Filters
    gservices_flags_exclusions: Filters
  }

  platform: {
    namespaces: string[]
    extra_product_makefiles: string[]
  }

  // Not part of the final config
  // includes: string[]

  deviceconfig: Record<string, DeviceConfigNamespace>

  synthetic_overlays: { [moduleName: string]: SyntheticOverlaySpec }

  filters: {
    overlay_keys: Filters
    overlay_inclusions: Filters
    overlay_files: Filters
    partitions: Filters
    file_exclusions: Filters
    file_inclusions: Filters
  }

  package_exclusions: string[]

  vintf_exclusions: string[]
  vintf_inclusions: string[]

  vintf_manifest_inclusions: { [part: string]: string[] }
  vintf_manifest_exclusions: { [part: string]: string[] }
  vintf_compat_matrix_inclusions: { [part: string]: string[] }
  vintf_compat_matrix_exclusions: { [part: string]: string[] }

  sepolicy_exclusions: { [part: string]: Sepolicy }
  sepolicy_inclusions: { [part: string]: Sepolicy }

  sysprop_exclusions: string[]
  sysprop_inclusions: string[]

  sysconfig_exclusions: string[]
  sysconfig_inclusions: string[]

  kernel_cmdline_exclusions: string[]
  kernel_cmdline_inclusions: string[]

  replacement_module_exclusions: string[]
  replacement_module_inclusions: string[]

  package_inclusions: { [pkgName: string]: PackageInclusionConfig }
  // Packages that are excluded from the system image, but are allowed to be installed manually.
  // Certificate digest will be checked agains the system image version before installation.
  installable_packages: string[]

  backport_dirs: { [part: string]: string[] }
  backport_files: { [part: string]: string[] }

  // Pixel-specific modem carrier_info additions; fails if the MCC/MNC already exists upstream.
  // A child config replaces an inherited entry with the same MCC/MNC, keeping other parent entries.
  pixel_modem_carrier_info_overrides: PixelModemCarrierInfoOverride[]

  // Additional AOSP packages to include in PRODUCT_PACKAGES.
  extra_packages: string[]

  // Variables for script/generate-release.sh and script/generate-delta.sh.
  // Value of null unsets the variable that was set by an included config.
  // Variables in AUTO_GENERATE_RELEASE_ENV_VARS are set automatically.
  generate_release_env: { [name: string]: GenerateReleaseEnvValue }

  apk_map: { [apk_path: string]: ApkMapping }
  apex_map: { [apex_path: string]: ApexMapping }
  unique_base_apks: string[]
  unique_base_apexes: string[]
}

export type GenerateReleaseEnvValue = string | boolean | null

export interface ApkMapping {
  stock_os_path: string
  alt_stock_os_paths?: string[]
  aosp_apk_name: string
}

export interface ApexMapping {
  stock_os_path: string
  stock_to_aosp_apk_name_mapping: { [stock_apk_name: string]: string }
}

export function getExcludedPackages(config: DeviceConfig) {
  return new Set(config.package_exclusions.concat(config.installable_packages))
}

export function getExcludedPackagesMinusBasePackages(config: DeviceConfig, apkProcessorResult: ApkProcessorResult) {
  let res = new Set(config.package_exclusions.concat(config.installable_packages))
  let presentBasePackages = apkProcessorResult.presentBasePackages
  for (let pkg of presentBasePackages) {
    res.delete(pkg)
  }
  return res
}

export interface Sepolicy {
  contexts: { [fileName: string]: string[] }
  mac_permissions_entries: string[]
  types: { [name: string]: string[] } // type name -> type attributes
  typeAttrNames: string[]
  cil: string[]
  recoveryOnlyPolicy: string[]
  disassembled: DisassembledSepolicy
}

// synthetic overlay is created by copying resources from a regular (non-overlay) package
interface SyntheticOverlaySpec {
  // Only the first available path will be used. This behavior was added to support packages that
  // are stored under different paths across devices
  sourcePaths: string[]
  moduleName: string
  targetPackage: string
  targetName?: string
  resourcesToInclude: Map<string, string[]>
}

export interface PackageInclusionConfig {
  max_known_version?: string
  flags?: string[]
  include_uses_permissions?: string[]
  pregrantable_permissions?: string[]
  remove_permissions?: string[]
  sysconfig_inclusions?: string[]
  sysconfig_exclusions?: string[]
}

export interface PackagePermsConfig {
  pregrantablePerms: Set<string>
  removePerms: Set<string>
}

export function getPackagePermsConfig(pic: PackageInclusionConfig) {
  return {
    pregrantablePerms: new Set(pic.pregrantable_permissions ?? []),
    removePerms: new Set(pic.remove_permissions ?? []),
  } as PackagePermsConfig
}

interface DeviceListConfig {
  type: ConfigType.DeviceList
  devices: string[] // config paths

  // Not part of the final config
  // includes: string[]
}

// Untyped because this isn't a full config
export const EMPTY_FILTERS = {
  mode: FilterMode.Exclude,
  match: [],
  prefix: [],
  suffix: [],
  substring: [],
  regex: [],
} as SerializedFilters
// Same, but defaults to inclusion list
export const EMPTY_INCLUDE_FILTERS = {
  ...structuredClone(EMPTY_FILTERS),
  mode: FilterMode.Include,
} as SerializedFilters

const DEFAULT_CONFIG_BASE = {
  type: ConfigType.Device,
  device: {
    is_beta_build_id: false,
    is_beta_backport_build_id: false,
    backport_bootloader_firmware: false,
    backport_radio_firmware: false,
    odm_skus: [],
    gservices_flags_inclusions: structuredClone(EMPTY_INCLUDE_FILTERS),
    gservices_flags_exclusions: structuredClone(EMPTY_INCLUDE_FILTERS),
  },
  platform: {
    namespaces: [],
    extra_product_makefiles: [],
  },
  deviceconfig: {},
  synthetic_overlays: {},
  filters: {
    overlay_keys: structuredClone(EMPTY_FILTERS),
    overlay_inclusions: structuredClone(EMPTY_FILTERS),
    overlay_files: structuredClone(EMPTY_FILTERS),
    partitions: structuredClone(EMPTY_FILTERS),
    file_exclusions: structuredClone(EMPTY_FILTERS),
    file_inclusions: structuredClone(EMPTY_INCLUDE_FILTERS),
  },
  package_exclusions: [],

  vintf_interface_exclusions: [],
  vintf_interface_inclusions: [],

  vintf_manifest_inclusions: {},
  vintf_manifest_exclusions: {},
  vintf_compat_matrix_exclusions: {},
  vintf_compat_matrix_inclusions: {},

  selinux_config_exclusions: {},
  selinux_config_inclusions: {},

  sysconfig_exclusions: [],
  sysconfig_inclusions: [],

  sysprop_exclusions: [],
  sysprop_inclusions: [],

  kernel_cmdline_exclusions: [],
  kernel_cmdline_inclusions: [],

  replacement_module_exclusions: [],
  replacement_module_inclusions: [],

  package_inclusions: {},
  installable_packages: [],

  backport_dirs: {},
  backport_files: {},

  pixel_modem_carrier_info_overrides: [],

  extra_packages: [],

  generate_release_env: {},

  apk_map: {},
  apex_map: {},
  unique_base_apks: [],
  unique_base_apexes: [],
}

export type DeviceBuildId = string

export function getDeviceBuildId(config: DeviceConfig, buildId: string = config.device.build_id) {
  return makeDeviceBuildId(config.device.name, resolveBuildId(buildId, config))
}

export function makeDeviceBuildId(deviceName: string, buildId: string) {
  return deviceName + ' ' + buildId
}

export function resolveBuildId(str: string, config: DeviceConfig) {
  switch (str) {
    case 'cur':
      return config.device.build_id!
    case 'prev':
      return config.device.prev_build_id!
    default: {
      return str
    }
  }
}

export const DEVICE_CONFIGS_FLAG = {
  devices: Flags.string({
    char: 'd',
    description: `Device or DeviceList config paths or names`,
    multiple: true,
    default: ['all'],
  }),
}

export const DEVICE_CONFIGS_FLAG_WITH_BUILD_ID = {
  ...DEVICE_CONFIGS_FLAG,
  buildId: Flags.string({
    char: 'b',
    description: 'override build id that is specified in device config',
  }),
}

interface DeviceConfigFlags {
  devices: string[]
  buildId?: string
}

export async function loadDeviceConfigs2(flags: DeviceConfigFlags) {
  return await loadDeviceConfigs(flags.devices, flags.buildId)
}

const DEVICE_CONFIG_NAMESPACE_PATTERN = /^\w[\w.-]*$/
const PACKAGE_NAME_PATTERN = /^\w+(\.\w+)+$/

function validateDeviceConfigNamespaces(config: DeviceConfig) {
  let { name } = config.device
  for (let [namespace, entry] of Object.entries(config.deviceconfig)) {
    assert(DEVICE_CONFIG_NAMESPACE_PATTERN.test(namespace), `${name}: invalid DeviceConfig namespace ${namespace}`)
    assert(entry.flags, `${name}: no DeviceConfig flags for ${namespace}`)
    for (let [scope, flags] of Object.entries(entry.flags)) {
      assert(
        scope === DEVICE_CONFIG_GLOBAL_SCOPE || PACKAGE_NAME_PATTERN.test(scope),
        `${name}: invalid DeviceConfig scope ${scope} for ${namespace}`,
      )
      assert(
        Array.isArray(flags) && flags.every(flag => typeof flag === 'string'),
        `${name}: invalid DeviceConfig flags for ${namespace}`,
      )
    }
    // A null version_apk sends no version, so a version package would have no effect.
    assert(
      entry.version_package === undefined || entry.version_apk !== null,
      `${name}: ${namespace} sets version_package with a null version_apk`,
    )
  }
}

// Each string should refer to a Device or DeviceList config.
// There's two supported string formats: config path and config name from config dir (without .yml suffix),
// i.e. path/to/device_name.yml and device_name
export async function loadDeviceConfigs(strings: string[], buildIdOverride?: string) {
  const configFileSuffix = '.yml'

  let promises: Promise<DeviceConfig>[] = []

  for (let string of strings) {
    let configPath: string
    if (string.endsWith(configFileSuffix)) {
      configPath = string
    } else {
      configPath = path.join(DEVICE_CONFIG_DIR, string + configFileSuffix)
    }
    promises.push(...(await loadDeviceConfigsFromPath(configPath)))
  }

  // Map is used to make sure there's at most one config per device
  let map = new Map<string, DeviceConfig>()

  for await (let config of promises) {
    let key = config.device.name
    validateDeviceConfigNamespaces(config)
    if (map.get(key) !== undefined) {
      console.warn(`loadDeviceConfigs: more than one config was passed for ${key}, only the last one will be used`)
    }
    if (buildIdOverride !== undefined) {
      config.device.build_id = buildIdOverride
    }
    const backportsCarrierSettings = config.backport_dirs.product?.includes('etc/CarrierSettings')
    if (config.device.backport_radio_firmware) {
      assert(
        backportsCarrierSettings,
        `${key}: backport_radio_firmware requires product/etc/CarrierSettings in backport_dirs.product`,
      )
    }
    if (backportsCarrierSettings) {
      assert(
        config.device.backport_build_id !== undefined,
        `${key}: backport_dirs.product includes etc/CarrierSettings but device.backport_build_id is missing`,
      )
    }
    checkGenerateReleaseEnv(config)
    map.set(key, config)
  }

  return Array.from(map.values())
}

const AUTO_GENERATE_RELEASE_ENV_VARS = new Set(['BOOTLOADER', 'RADIO', 'STOCK_APEXES'])

function checkGenerateReleaseEnv(config: DeviceConfig) {
  for (let [name, value] of Object.entries(config.generate_release_env)) {
    assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), name)
    assert(!AUTO_GENERATE_RELEASE_ENV_VARS.has(name), name)
    assert(
      value === null || typeof value === 'string' || typeof value === 'boolean',
      `expected string, boolean or null value, got ${JSON.stringify(value)}` +
        (typeof value === 'number' ? ' (numbers have to be quoted)' : ''),
    )
  }
}

async function loadAndMergeDeviceConfig(configPath: string) {
  return await loadAndMergeConfig(configPath, DEFAULT_CONFIG_BASE)
}

async function loadDeviceConfigFromPath(configPath: string): Promise<DeviceConfig> {
  let merged = await loadAndMergeDeviceConfig(configPath)
  let type = merged.type
  delete merged.type
  assert(type === ConfigType.Device)

  let res = merged as DeviceConfig
  checkConfigName(res, configPath)
  return res
}

function checkConfigName(config: DeviceConfig, configPath: string) {
  let configName = path.basename(configPath, '.yml')
  let deviceName = config.device.name
  assert(configName === deviceName, `config name doesn't match device name (${deviceName}): ${configPath}`)
}

async function loadDeviceConfigsFromPath(configPath: string): Promise<Promise<DeviceConfig>[]> {
  let merged = await loadAndMergeDeviceConfig(configPath)
  let type = merged.type
  delete merged.type

  if (type === ConfigType.Device) {
    let res = merged as DeviceConfig
    checkConfigName(res, configPath)
    return [Promise.resolve(res)]
  } else if (type === ConfigType.DeviceList) {
    // Load all the device configs
    let list = merged as DeviceListConfig
    let devices: Promise<DeviceConfig>[] = []
    for (let devicePath of list.devices) {
      devicePath = path.resolve(path.dirname(configPath), devicePath)
      devices.push(loadDeviceConfigFromPath(devicePath))
    }
    return devices
  }
  throw new Error(`Unknown config type ${type}`)
}

export function getDeviceNames(configs: DeviceConfig[]) {
  return configs.map(c => c.device.name).join(' ')
}
