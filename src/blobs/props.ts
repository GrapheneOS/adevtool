import assert from 'assert'
import path from 'path'
import { DeviceConfig } from '../config/device'
import { assertDefined, mapGet } from '../util/data'
import { isFile, readFile } from '../util/fs'
import { parseLines } from '../util/parse'
import {
  ALL_SYS_PARTITIONS,
  Partition,
  partitionRelativePath,
  PathResolver,
  PathResolverContext,
} from '../util/partitions'

export type PartitionProps = Map<string, Map<string, string>>

export function getProp(props: PartitionProps, key: string): string | undefined {
  for (let partition of BUILD_PROP_PARTITION_PRECEDENCE) {
    let v = props.get(partition)?.get(key)
    if (v !== undefined && v !== '') {
      return v
    }
  }
  return undefined
}

export function synthRoProduct(props: PartitionProps, name: string): string | undefined {
  let direct = getProp(props, `ro.product.${name}`)
  if (direct) {
    return direct
  }
  for (let source of RO_PRODUCT_PROPS_DEFAULT_SOURCE_ORDER) {
    let v = getProp(props, `ro.product.${source}.${name}`)
    if (v) {
      return v
    }
  }
  return undefined
}

export function deriveBuildFingerprint(props: PartitionProps): string | undefined {
  let direct = getProp(props, BUILD_FINGERPRINT_PROP)
  if (direct) {
    return direct
  }
  let brand = synthRoProduct(props, 'brand')
  let device = synthRoProduct(props, 'device')
  let name = synthRoProduct(props, 'name')
  let release = getProp(props, BUILD_VERSION_RELEASE_OR_CODENAME_PROP)
  let id = getProp(props, BUILD_ID_PROP)
  let incremental = getProp(props, BUILD_VERSION_INCREMENTAL_PROP)
  let type = getProp(props, BUILD_TYPE_PROP)
  let tags = getProp(props, BUILD_TAGS_PROP)
  if (brand && device && name && release && id && incremental && type && tags) {
    return `${brand}/${name}/${device}:${release}/${id}/${incremental}:${type}/${tags}`
  }
  return undefined
}

export interface PropChanges {
  added: Map<string, string>
  modified: Map<string, Array<string>>
  removed: Map<string, string>
}

export interface PropFilters {
  keys?: Array<string>
  prefixes?: Array<string>
}

// Imports remain in the file until init can expand the bootloader properties.
// Keep them out of the static map used by state collection and property diffs.
type PropLine = { key: string; value: string } | { import: string }
export type OrderedPropFiles = Map<string, PropLine[]>

function* parsePropLines(file: string): Generator<PropLine> {
  for (let line of parseLines(file)) {
    if (line.startsWith('#')) continue
    if (line.startsWith('import ')) {
      yield { import: line }
      continue
    }
    let separator = line.indexOf('=')
    if (separator === -1) {
      switch (line) {
        // a bug in sysprop files on tangorpro and felix
        case 'setprop':
          continue
        // a bug in sysprop files on rango
        case 'ro.vendor.primarydisplay.xrr.vrr.expected_present.headsup_ns':
          continue
        default:
          throw new Error('unexpected line in sysprop file: ' + line)
      }
    }
    yield { key: line.slice(0, separator).trimEnd(), value: line.slice(separator + 1).trimStart() }
  }
}

export function parseProps(file: string, orderedFiles?: OrderedPropFiles, partition?: string) {
  let props = new Map<string, string>()
  let lines = Array.from(parsePropLines(file))
  for (let line of lines) {
    if ('key' in line) props.set(line.key, line.value)
  }
  if (orderedFiles && partition && lines.some(line => 'import' in line)) {
    orderedFiles.set(partition, lines)
  }
  return props
}

export function validateRecoveryImports(files: OrderedPropFiles) {
  if (!files.has(Partition.Recovery)) return

  // build/make/core/Makefile constructs prop.default by concatenating these
  // build.prop files. Only recovery-specific imports lack a generation path.
  let imports = (part: Partition) => (files.get(part) ?? []).flatMap(line => ('import' in line ? [line.import] : []))
  let partitions = [Partition.System, Partition.Vendor, Partition.Odm, Partition.Product, Partition.SystemExt]
  assert.deepStrictEqual(
    imports(Partition.Recovery),
    partitions.flatMap(imports),
    'Unexpected imports in recovery prop.default',
  )
}

type PropImports = NonNullable<DeviceConfig['sysprop_imports']>

function checkedImport(line: string, imports: PropImports, directory?: string) {
  let [, file, filter, ...extra] = line.split(/ +/)
  let dir = path.dirname(file).slice(1)
  // Only import other filtered files. Keep the filename substitutions literal.
  assert(file.startsWith('/') && imports.directories.includes(dir) && (!directory || dir === directory), line)
  assert(/^(?:[a-zA-Z0-9_.-]|\$\{ro\.boot\.[a-zA-Z0-9_.-]+\})+\.prop$/.test(path.basename(file)), line)
  assert(extra.length === 0 && (!filter || /^[a-zA-Z0-9_.-]*\*?$/.test(filter)), line)
  return line
}

function sortedProps(props: Map<string, string>) {
  return Array.from(props.entries())
    .sort()
    .map(([k, v]) => `${k}=${v}`)
}

export function formatPartitionProps(props: Map<string, string>, lines?: PropLine[], imports?: PropImports): string[] {
  if (!lines) return sortedProps(props)
  assert(imports, 'Stock build.prop contains imports. Configure sysprop_imports before generating the vendor module.')

  // Keep assignments on the correct side of each import. The last assignment
  // wins for duplicate static keys, including any overrides from the generator.
  let last = new Map<string, PropLine>()
  for (let line of lines) {
    if ('key' in line) last.set(line.key, line)
  }
  let result: string[] = []
  let group = new Map<string, string>()
  for (let line of lines) {
    if ('import' in line) {
      result.push(...sortedProps(group), checkedImport(line.import, imports))
      group.clear()
    } else if (last.get(line.key) === line && props.has(line.key)) {
      group.set(line.key, mapGet(props, line.key))
    }
  }
  for (let [key, value] of props) {
    if (!last.has(key)) group.set(key, value)
  }
  return result.concat(sortedProps(group))
}

export function filterImportedProps(file: string, directory: string, imports: PropImports, exclusions: Set<string>) {
  let lines = []
  for (let line of parsePropLines(file)) {
    if ('import' in line) {
      lines.push(checkedImport(line.import, imports, directory))
      continue
    }
    let { key, value } = line
    if (!imports.keys.includes(key) || exclusions.has(key) || exclusions.has(stringifySysProp(key, value))) continue
    lines.push(`${key}=${value}`)
  }
  return lines.join('\n') + '\n'
}

export function stringifySysProp(key: string, value: string) {
  return value.length === 0 ? key + ' =' : key + ' = ' + value
}

export async function loadPartitionProps(
  pathResolver: PathResolver,
  config: DeviceConfig | null = null,
  isForPrepModule: boolean = false,
  orderedFiles?: OrderedPropFiles,
) {
  let partProps = new Map<string, Map<string, string>>() as PartitionProps

  for (let partition of ALL_SYS_PARTITIONS) {
    let relPath: string
    switch (partition) {
      case Partition.System:
      case Partition.Vendor:
        relPath = 'build.prop'
        break
      case Partition.Odm:
      case Partition.OdmDlkm:
      case Partition.Product:
      case Partition.SystemDlkm:
      case Partition.SystemExt:
      case Partition.VendorDlkm:
        relPath = 'etc/build.prop'
        break
      case Partition.Recovery:
        relPath = 'prop.default'
        break
      default:
        continue
    }
    let propPath = pathResolver.resolve(partition, relPath)
    if (partition === Partition.SystemDlkm && !(await isFile(propPath))) {
      continue
    }
    let props = parseProps(await readFile(propPath), orderedFiles, partition)
    if (
      !isForPrepModule &&
      config !== null &&
      (config.device.backport_bootloader_firmware || config.device.backport_radio_firmware) &&
      pathResolver.context === PathResolverContext.UNPACKED_IMAGE &&
      partition === Partition.Vendor
    ) {
      let overlayPropsPath = path.join(
        assertDefined(pathResolver.overlay?.basePath, pathResolver.basePath),
        partitionRelativePath(partition, PathResolverContext.UNPACKED_IMAGE),
        'build.prop',
      )
      let overlayProps = parseProps(await readFile(overlayPropsPath))
      let overlaidProps = []
      if (config.device.backport_bootloader_firmware) {
        overlaidProps.push(BOOTLOADER_VERSION_PROP)
      }
      if (config.device.backport_radio_firmware && config.device.has_cellular) {
        overlaidProps.push(BASEBAND_VERSION_PROP)
        // overlaidProps.push('ro.vendor.build.svn')
      }
      for (let prop of overlaidProps) {
        assert(props.has(prop))
        props.set(prop, mapGet(overlayProps, prop))
      }
    }
    partProps.set(partition, props)
  }

  if (orderedFiles) validateRecoveryImports(orderedFiles)
  return partProps
}

export const BOOTLOADER_VERSION_PROP = 'ro.build.expect.bootloader'
export const BASEBAND_VERSION_PROP = 'ro.build.expect.baseband'
export const MULTI_SIM_CONFIG_PROP = 'persist.radio.multisim.config'
export const BUILD_DATE_UTC_PROP = 'ro.build.date.utc'
export const BUILD_FINGERPRINT_PROP = 'ro.build.fingerprint'
export const BUILD_ID_PROP = 'ro.build.id'
export const BUILD_TAGS_PROP = 'ro.build.tags'
export const BUILD_TYPE_PROP = 'ro.build.type'
export const BUILD_VERSION_INCREMENTAL_PROP = 'ro.build.version.incremental'
export const BUILD_VERSION_RELEASE_OR_CODENAME_PROP = 'ro.build.version.release_or_codename'
export const BUILD_VERSION_SDK_PROP = 'ro.build.version.sdk'
export const BUILD_VERSION_SECURITY_PATCH_PROP = 'ro.build.version.security_patch'
export const BOOT_HARDWARE_PROP = 'ro.boot.hardware'
export const HARDWARE_PROP = 'ro.hardware'
export const INCREMENTAL_ENABLE_PROP = 'ro.incremental.enable'
export const LOW_RAM_PROP = 'ro.config.low_ram'
export const OPENGL_ES_VERSION_PROP = 'ro.opengles.version'
export const PRODUCT_CPU_ABILIST_PROP = 'ro.product.cpu.abilist'
export const PRODUCT_FIRST_API_LEVEL_PROP = 'ro.product.first_api_level'
export const SCREEN_DENSITY_PROP = 'ro.sf.lcd_density'

// Precedence for duplicate properties loaded from regular partition build.prop
// files. system/core/init/property_service.cpp#PropertyLoadBootDefaults()
// loads them from least to most product-specific, and
// system/core/init/property_service.cpp#LoadProperties() lets later duplicate
// values override earlier ones.
export const BUILD_PROP_PARTITION_PRECEDENCE: readonly Partition[] = [
  Partition.Product,
  Partition.Odm,
  Partition.Vendor,
  Partition.SystemExt,
  Partition.System,
]

// Source order used by
// system/core/init/property_service.cpp#property_initialize_ro_product_props()
// when deriving bare `ro.product.<name>` values from
// `ro.product.<source>.<name>` variants. This mirrors
// system/core/init/property_service.cpp#RO_PRODUCT_PROPS_DEFAULT_SOURCE_ORDER.
export const RO_PRODUCT_PROPS_DEFAULT_SOURCE_ORDER: readonly Partition[] = BUILD_PROP_PARTITION_PRECEDENCE

// Source order used by
// system/core/init/property_service.cpp#property_initialize_ro_cpu_abilist()'s
// kAbilistSources for deriving ro.product.cpu.abilist*.
export const RO_CPU_ABILIST_SOURCE_ORDER: readonly Partition[] = [
  Partition.Product,
  Partition.Odm,
  Partition.Vendor,
  Partition.System,
]

export function diffPartitionProps(partPropsRef: PartitionProps, partPropsNew: PartitionProps) {
  let partChanges = new Map<string, PropChanges>()
  for (let [partition, propsNew] of partPropsNew.entries()) {
    let propsRef = partPropsRef.get(partition)
    let changes = {
      added: new Map<string, string>(),
      modified: new Map<string, Array<string>>(),
      removed: new Map<string, string>(),
    } as PropChanges

    // Added, modified
    for (let [newKey, newValue] of propsNew.entries()) {
      if (propsRef?.has(newKey)) {
        let refValue = propsRef.get(newKey)!
        if (newValue != refValue) {
          changes.modified.set(newKey, [refValue, newValue])
        }
      } else {
        changes.added.set(newKey, newValue)
      }
    }

    // Removed
    if (propsRef != null) {
      for (let [refKey, refValue] of propsRef.entries()) {
        if (!propsNew.has(refKey)) {
          changes.removed.set(refKey, refValue)
        }
      }
    }

    partChanges.set(partition, changes)
  }

  return partChanges
}
