import assert from 'assert'
import { promises as fs } from 'fs'
import path, { basename } from 'path'
import { GENERATE_RELEASE_ENV_FILE_NAME, getVersionCheckFilePath, VendorDirectories } from '../blobs/build'
import { BlobEntry } from '../blobs/entry'
import { PartPath } from '../blobs/file-list'
import { IMS_CARRIER_CONFIG_MODULE } from '../blobs/ims-carrier-config'
import { KERNEL_DIR_RELATIVE_PATH } from '../blobs/kernel'
import { getPartitionMakefileLines } from '../blobs/partition-images'
import { formatPartitionProps } from '../blobs/props'
import { DeviceConfig } from '../config/device'
import { RELATIVE_ADEVTOOL_PATH } from '../config/paths'
import { SystemState } from '../config/system-state'
import { PropResults } from '../frontend/generate'
import { MKBOOTIMG_ARGS_FILE_NAME } from '../frontend/source'
import { generateAndroidInfo } from '../images/firmware'
import { SystemServerClasspathJar } from '../processor/classpath'
import { SepolicyDirs } from '../processor/sepolicy'
import { VintfPaths } from '../processor/vintf'
import { LinkerConfig } from '../proto-ts/build/soong/linkerconfig/proto/linker_config'
import { assertDefined, mapGet, updateMultiMap } from '../util/data'
import { EntryFilterCmd, filterEntries } from '../util/exact-filter'
import { isFile, maybeStat, readFile } from '../util/fs'
import { MAKEFILE_HEADER } from '../util/headers'
import { EXT_SYS_PARTITIONS, Partition, PathResolver } from '../util/partitions'

const CONT_SEPARATOR = ' \\\n    '

const SEPOLICY_PARTITION_VARS: { [part: string]: string } = {
  system_ext: 'SYSTEM_EXT_PRIVATE_SEPOLICY_DIRS',
  product: 'PRODUCT_PRIVATE_SEPOLICY_DIRS',
  vendor: 'BOARD_VENDOR_SEPOLICY_DIRS',
  odm: 'BOARD_ODM_SEPOLICY_DIRS',
}

const SEPOLICY_PUBLIC_PARTITION_VARS: { [part: string]: string } = {
  system_ext: 'SYSTEM_EXT_PUBLIC_SEPOLICY_DIRS',
  product: 'PRODUCT_PUBLIC_SEPOLICY_DIRS',
}

const VINTF_COMPAT_MATRIX_VARS: { [part: string]: string } = {
  system: 'DEVICE_FRAMEWORK_COMPATIBILITY_MATRIX_FILE',
  system_ext: 'DEVICE_FRAMEWORK_COMPATIBILITY_MATRIX_FILE',
  product: 'DEVICE_PRODUCT_COMPATIBILITY_MATRIX_FILE',
  vendor: 'DEVICE_MATRIX_FILE',
}

const VINTF_MANIFEST_PARTITION_VARS: { [part: string]: string } = {
  system: 'DEVICE_FRAMEWORK_MANIFEST_FILE',
  system_ext: 'SYSTEM_EXT_MANIFEST_FILES',
  product: 'PRODUCT_MANIFEST_FILES',
  vendor: 'DEVICE_MANIFEST_FILE', // no 'S'
  odm: 'ODM_MANIFEST_FILES',
}

function startBlocks() {
  return [MAKEFILE_HEADER]
}

function finishBlocks(blocks: Array<string>) {
  return `${blocks.join('\n\n')}\n`
}

export function sanitizeBasename(path: string) {
  return basename(path).replaceAll(/[^a-z0-9_\-.]/g, '_')
}

function partPathToMakePath(pp: PartPath) {
  let copyPart = `TARGET_COPY_OUT_${pp.partition.toUpperCase()}`
  let relPath = pp.relPath
  switch (pp.partition) {
    case Partition.Recovery:
      relPath = path.join('root', relPath)
      break
    case Partition.VendorRamdisk:
      if (!relPath.startsWith('lib/modules/')) relPath = path.join('first_stage_ramdisk', relPath)
      break
  }
  return `$(${copyPart})/${relPath}`
}

export function blobToFileCopy(entry: BlobEntry, proprietaryDir: string) {
  let destPath = partPathToMakePath(entry.partPath)
  return `${proprietaryDir}/${entry.partPath.asPseudoPath()}:${destPath}`
}

export async function genModulesMakefile(config: DeviceConfig, fwPaths: string[] | null, dirs: VendorDirectories) {
  let blocks = startBlocks()
  blocks.push('LOCAL_PATH := $(call my-dir)', `ifeq ($(TARGET_DEVICE),${config.device.name})`)

  if (fwPaths !== null) {
    // Soong-only builds don't read this file, they take the firmware images from TARGET_RADIO_FILES directly
    blocks.push('$(foreach f,$(TARGET_RADIO_FILES),$(call add-radio-file,$(patsubst $(LOCAL_PATH)/%,%,$(f))))')
  }

  blocks.push('endif')
  await fs.writeFile(path.join(dirs.out, 'Android.mk'), finishBlocks(blocks))
}

function addBlock(blocks: Array<string>, block: Array<string>) {
  if (block.length > 0) {
    blocks.push(block.join('\n'))
  }
}

function addContBlock(blocks: Array<string>, variable: string, items: Array<string> | undefined) {
  if (items !== undefined && items.length > 0) {
    blocks.push(`${variable} += \\
    ${items.map(i => i.replaceAll('"', '\\"')).join(CONT_SEPARATOR)}`)
  }
}

export interface BuildSystemPackages {
  type: string
  names: string[]
}

export async function genProductMakefile(
  config: DeviceConfig,
  packages: BuildSystemPackages[],
  copyFiles: string[],
  vintfPathsMap: Map<string, VintfPaths> | null,
  propResults: PropResults,
  systemServerCpJars: SystemServerClasspathJar[],
  dirs: VendorDirectories,
  pathResolver: PathResolver,
  customState: SystemState | null,
) {
  let blocks = startBlocks()

  blocks.push(`include ${getVersionCheckFilePath(dirs)}`)

  let buildId = config.device.build_id
  blocks.push(`ifneq ($(BUILD_ID),${buildId})
  $(error BUILD_ID: expected ${buildId}, got $(BUILD_ID))
endif`)

  let splOverride = config.device.platform_security_patch_level_override
  if (splOverride !== undefined) {
    blocks.push(`ifneq ($(PLATFORM_SECURITY_PATCH),${splOverride})
  $(error PLATFORM_SECURITY_PATCH: expected ${splOverride}, got $(PLATFORM_SECURITY_PATCH))
endif`)
  }

  blocks.push(
    `$(call inherit-product, ${path.join(
      RELATIVE_ADEVTOOL_PATH,
      'config/mk',
      config.device.vendor,
      'device',
      config.device.name,
      'device.mk',
    )})`,
  )

  for (let mk of config.platform.extra_product_makefiles) {
    blocks.push(`include ${mk}`)
  }

  blocks.push('PRODUCT_SOONG_NAMESPACES += ' + dirs.out)
  if (config.device.import_ims_carrier_configs) {
    blocks.push(
      `$(call soong_config_set,imsstack_namespace,use_carrier_config_ext,true)
$(call soong_config_set,imsstack_namespace,device_carrier_config,//${dirs.out}:${IMS_CARRIER_CONFIG_MODULE})`,
    )
  }

  let productProps = mapGet(propResults.stockProps, Partition.Product)

  let productName =
    config.device.vendor === 'moto' ? config.device.name : mapGet(productProps, 'ro.product.product.name')
  if (productName.endsWith('_beta')) {
    productName = productName.slice(0, -'_beta'.length)
  }

  blocks.push(`PRODUCT_NAME := ${productName}
PRODUCT_DEVICE := ${productName}
PRODUCT_MODEL := ${mapGet(productProps, 'ro.product.product.model')}
PRODUCT_BRAND := ${mapGet(productProps, 'ro.product.product.brand')}
PRODUCT_MANUFACTURER := ${mapGet(productProps, 'ro.product.product.manufacturer')}`)

  const displaySize = config.device.outer_display_size ?? config.device.stable_display_size
  if (displaySize !== undefined) {
    const canvasSize = Math.min(displaySize.width, displaySize.height)
    blocks.push(`$(call soong_config_set,bootanimation_zip,canvas_size,${canvasSize})`)
  }

  if (customState !== null) {
    blocks.push(`$(call soong_config_set,framework_res,stable_ids,${getFrameworkResStableIdsPath(dirs)})`)
  }

  let propConfigs: string[] = []

  let attestationProps = ['brand', 'device', 'manufacturer', 'model', 'name']
  for (let name of attestationProps) {
    let k = `ro.product.${name}_for_attestation`
    let v = productProps.get(k)
    if (v !== undefined) {
      propConfigs.push(`PRODUCT_${name.toUpperCase()}_FOR_ATTESTATION := ${v}`)
    }
  }

  let propMap = new Map<string, [string, string][]>()
  propMap.set(Partition.Vendor, [
    ['PRODUCT_SHIPPING_API_LEVEL', 'ro.product.first_api_level'],
    ['TARGET_BOOTLOADER_BOARD_NAME', 'ro.product.board'],
    ['TARGET_SCREEN_DENSITY', 'ro.sf.lcd_density'],
  ])

  for (let [part, props] of propMap) {
    let partProps = propResults.stockProps.get(part)
    if (partProps === undefined) {
      // TODO should no longer be needed after all state is regened
      continue
    }
    for (let [k, v] of props) {
      let value = partProps.get(v)
      if (value === undefined) {
        continue
      }
      propConfigs.push(makeKvLine(k, value))
    }
  }

  addBlock(blocks, propConfigs)

  let fsConfigFiles = ['etc/fs_config_dirs', 'etc/fs_config_files']

  let fsConfigLines = []
  let aids = new Map<number, string>([
    [0, 'root'],
    [1000, 'system'],
    [1001, 'radio'],
    [1002, 'bluetooth'],
  ])

  for (let partition of EXT_SYS_PARTITIONS) {
    let groupStr = await readFile(pathResolver.resolve(partition, 'etc/group'))
    for (let group of groupStr.split('\n')) {
      if (group.length === 0) {
        continue
      }
      let parts = group.split(':')
      assert(parts.length === 4, group)
      let name = parts[0]
      assert(name.startsWith(partition + '_'), group)
      assert(parts[1].length === 0, group)
      let uid = parseInt(parts[2])
      assert(uid > 0, group)
      assert(parts[3].length === 0, group)
      aids.set(uid, name)
      fsConfigLines.push(`[AID_${name.toUpperCase()}]`)
      fsConfigLines.push(`value: ${uid}`)
    }
    for (let configFile of fsConfigFiles) {
      let configPath = pathResolver.resolve(partition, configFile)
      let stat = await maybeStat(configPath)
      if (!stat || stat.size === 0) continue
      assert(config.device.vendor === 'moto', configPath)
      // Packed fs_path_config records produced by fs_config_generator.py.
      let data = await fs.readFile(configPath)
      for (let offset = 0; offset < data.length; ) {
        let length = data.readUInt16LE(offset)
        assert(length > 16 && offset + length <= data.length, configPath)
        let name = data.toString('utf8', offset + 16, offset + length).split('\0')[0]
        if (name.startsWith(partition + '/')) {
          assert(/^[\w./@+-]+\*?$/.test(name), name)
          fsConfigLines.push(
            `[${name}]`,
            'mode: ' +
              data
                .readUInt16LE(offset + 2)
                .toString(8)
                .padStart(4, '0'),
            'user: ' + mapGet(aids, data.readUInt16LE(offset + 4)),
            'group: ' + mapGet(aids, data.readUInt16LE(offset + 6)),
            'caps: ' + data.readBigUInt64LE(offset + 8),
          )
        }
        offset += length
      }
    }
  }

  if (fsConfigLines.length > 0) {
    fsConfigLines.push('')
    let fsConfigPath = path.join(dirs.out, 'config.fs')
    await fs.writeFile(fsConfigPath, fsConfigLines.join('\n'))
    blocks.push(`TARGET_FS_CONFIG_GEN += ${fsConfigPath}`)
  }

  let vendorProps = mapGet(propResults.stockProps, Partition.Vendor)
  const recoveryMinUiPrefix = 'ro.minui.'
  let collator = new Intl.Collator()

  let recoveryConfigs: string[] = []
  Array.from(vendorProps.entries())
    .filter(([k]) => k.startsWith(recoveryMinUiPrefix))
    .sort(([a], [b]) => collator.compare(a, b))
    .forEach(([k, v]) => {
      let name = k.substring(recoveryMinUiPrefix.length)
      recoveryConfigs.push(makeKvLine('TARGET_RECOVERY_' + name.toUpperCase(), v))
    })

  let recoveryProps = mapGet(propResults.stockProps, Partition.Recovery)

  const recoveryUiPrefix = 'ro.recovery.ui.'
  Array.from(recoveryProps.entries())
    .filter(([k]) => k.startsWith(recoveryUiPrefix))
    .sort(([a], [b]) => collator.compare(a, b))
    .forEach(([k, v]) => {
      let name = k.substring(recoveryUiPrefix.length)
      recoveryConfigs.push(makeKvLine('TARGET_RECOVERY_UI_' + name.toUpperCase(), v))
    })

  let recoveryFstab = path.join(dirs.proprietary, 'recovery/system/etc/recovery.fstab')
  if (await isFile(recoveryFstab)) {
    recoveryConfigs.push(makeKvLine('TARGET_RECOVERY_FSTAB', recoveryFstab))
  }
  let recoveryWipe = path.join(dirs.proprietary, 'recovery/system/etc/recovery.wipe')
  if (await isFile(recoveryWipe)) {
    recoveryConfigs.push(makeKvLine('TARGET_RECOVERY_WIPE', recoveryWipe))
  }

  addBlock(blocks, recoveryConfigs)

  if (vintfPathsMap !== null) {
    for (let [partition, vintfPaths] of vintfPathsMap.entries()) {
      let cmVar = VINTF_COMPAT_MATRIX_VARS[partition]
      if (cmVar === undefined) {
        assert(vintfPaths.compatMatrices.length === 0)
      } else {
        addContBlock(blocks, cmVar, vintfPaths.compatMatrices)
      }
      for (let [sku, manifest] of vintfPaths.skuManifests) {
        let prefix = partition === Partition.Vendor ? 'DEVICE' : 'ODM'
        blocks.push(prefix + '_MANIFEST_SKUS += ' + sku)
        blocks.push(prefix + '_MANIFEST_' + sku.toUpperCase() + '_FILES += ' + manifest)
      }
      if (vintfPaths.skuManifestsModule !== null) {
        blocks.push('PRODUCT_PACKAGES += ' + vintfPaths.skuManifestsModule)
      }
      if (vintfPaths.baseManifestFile !== null) {
        blocks.push(assertDefined(VINTF_MANIFEST_PARTITION_VARS[partition]) + ' += ' + vintfPaths.baseManifestFile)
      }
      addContBlock(blocks, `# ${partition} vintf_fragments\nPRODUCT_PACKAGES`, vintfPaths.manifestFragments)
    }
  }

  if (customState !== null) {
    let lines = await Promise.all(
      [Partition.Product, Partition.Vendor].map(async part => {
        let configPb = pathResolver.resolve(part, 'etc/linker.config.pb')
        if (!(await isFile(configPb))) {
          return null
        }
        let config = LinkerConfig.decode(await fs.readFile(configPb))
        assert(config.permittedPaths.length === 0)
        assert(config.contributions.length === 0)
        assert(!config.visible)
        assert(config.requireLibs.length === 0)
        assert(config.contributions.length === 0)

        let provideLibs = config.provideLibs
        if (provideLibs.length === 0) {
          return null
        }

        let obj = {
          provideLibs,
        }

        let configJson = path.join(dirs.proprietary, `linker.config-${part}.json`)
        await fs.writeFile(configJson, JSON.stringify(obj, null, 4))
        return `PRODUCT_${part.toUpperCase()}_LINKER_CONFIG_FRAGMENTS += ${configJson}`
      }),
    )
    let block = lines.filter(l => l !== null).join('\n')
    if (block.length > 0) {
      blocks.push(block)
    }

    let sscpJars = new Map<string, string[]>()
    for (let jar of systemServerCpJars) {
      updateMultiMap(sscpJars, jar.makefileArrayName, jar.makefileName)
    }

    for (let [arrName, entries] of sscpJars.entries()) {
      addContBlock(blocks, arrName, entries)
    }
  }

  let missingProps = propResults.missingProps
  if (missingProps !== undefined) {
    let dirName = path.join(dirs.out, 'sysprop')
    await fs.mkdir(dirName)

    let writes: Promise<void>[] = []
    let propFiles: string[] = []
    for (let [partition, props] of missingProps.entries()) {
      if (partition === Partition.Recovery) continue
      let propLines = formatPartitionProps(props, propResults.orderedPropFiles.get(partition), config.sysprop_imports)
      if (propLines.length === 0) continue
      propLines.push('')
      let propFileName = partition + '.prop'

      writes.push(fs.writeFile(path.join(dirName, propFileName), propLines.join('\n')))

      propFiles.push(`TARGET_${partition.toUpperCase()}_PROP += ${path.join(dirName, propFileName)}`)
    }
    addBlock(blocks, propFiles)
    await Promise.all(writes)
  }

  blocks.push(`USE_STOCK_KERNEL ?= false
ifeq ($(USE_STOCK_KERNEL),true)
  TARGET_KERNEL_DIR := ${path.join(dirs.out, KERNEL_DIR_RELATIVE_PATH)}
endif`)

  for (let group of packages) {
    addContBlock(blocks, '# ' + group.type + '\nPRODUCT_PACKAGES', group.names)
  }

  addContBlock(blocks, 'PRODUCT_COPY_FILES', copyFiles)

  let file = finishBlocks(blocks)

  await Promise.all([
    genProductsMakefile(productName, dirs),
    fs.writeFile(path.join(dirs.out, productName + '.mk'), file),
  ])
}

export async function genBoardMakefile(
  config: DeviceConfig,
  sepolicyDirs: SepolicyDirs | null,
  propResults: PropResults,
  fwPaths: string[] | null,
  dirs: VendorDirectories,
  pathResolver: PathResolver,
  isForStateCollectionBuild: boolean,
) {
  let blocks = startBlocks()

  if (isForStateCollectionBuild) {
    blocks.push('ADEVTOOL_STATE_COLLECTION := true')
  }

  blocks.push(
    'include ' +
      path.join(
        RELATIVE_ADEVTOOL_PATH,
        'config/mk',
        config.device.vendor,
        'device',
        config.device.name,
        'BoardConfig-base.mk',
      ),
  )

  blocks.push((await getPartitionMakefileLines(pathResolver.basePath, config)).join('\n'))

  for (let part of [Partition.VendorBoot, Partition.InitBoot]) {
    let filePath = path.join(pathResolver.basePath, part, MKBOOTIMG_ARGS_FILE_NAME)
    if (!(await isFile(filePath))) {
      continue
    }
    let keyValues = (await readFile(filePath)).split('\0')
    assert(keyValues[keyValues.length - 1] === '')
    assert(keyValues.length % 2 === 1)
    for (let i = 0; i < keyValues.length - 1; i += 2) {
      let k = keyValues[i]
      let v = keyValues[i + 1]
      switch (k) {
        case '--header_version': {
          switch (part) {
            case Partition.VendorBoot: {
              blocks.push('BOARD_BOOT_HEADER_VERSION := ' + v)
              blocks.push('BOARD_MKBOOTIMG_ARGS += --header_version $(BOARD_BOOT_HEADER_VERSION)')
              break
            }
            case Partition.InitBoot: {
              blocks.push('BOARD_INIT_BOOT_HEADER_VERSION := ' + v)
              blocks.push('BOARD_MKBOOTIMG_INIT_ARGS += --header_version $(BOARD_INIT_BOOT_HEADER_VERSION)')
              break
            }
          }
          break
        }
        case '--vendor_cmdline': {
          let args = []
          let idx = 0
          while (idx < v.length) {
            let end = v.indexOf(' ', idx)
            if (end < 0) {
              end = v.length
            }
            let quoteIdx = v.indexOf('"', idx)
            if (quoteIdx >= idx && quoteIdx < end) {
              let closingQuoteIdx = v.indexOf('"', quoteIdx + 1)
              assert(closingQuoteIdx > quoteIdx)
              end = v.indexOf(' ', closingQuoteIdx)
              if (end < 0) {
                end = v.length
              }
            }
            let arg = v.substring(idx, end)
            idx = end + 1
            args.push(arg)
          }

          let cmd = {
            entries: args,
            exclusions: new Set(config.kernel_cmdline_exclusions),
            inclusions: new Set(config.kernel_cmdline_inclusions),
            unknownEntriesMessagePrefix: 'included unknown kernel cmdline args',
            yamlPath: [''],
          } as EntryFilterCmd

          addContBlock(blocks, 'BOARD_KERNEL_CMDLINE', filterEntries(cmd))
          break
        }
        default:
          break
      }
    }
  }

  let filePath = path.join(pathResolver.basePath, 'vendor_boot/bootconfig')
  if (await isFile(filePath)) {
    let res = (await readFile(filePath)).split('\n')
    if (res[res.length - 1] === '') {
      res = res.slice(0, -1)
    }
    addContBlock(blocks, 'BOARD_BOOTCONFIG', res)
  }

  if (!isForStateCollectionBuild) {
    addContBlock(blocks, 'AB_OTA_PARTITIONS', propResults.missingOtaParts)
  }

  if (fwPaths !== null) {
    let boardInfo = []
    if (config.device.vendor !== 'moto') {
      // Generate android-info.txt from device and versions
      let androidInfo = generateAndroidInfo(config.device.name, propResults.stockProps)
      let androidInfoPath = path.join(dirs.firmware, 'android-info.txt')
      await fs.writeFile(androidInfoPath, androidInfo)
      boardInfo.push(makeKvLine('TARGET_BOARD_INFO_FILE', androidInfoPath))
    }
    boardInfo.push(makeKvLine('TARGET_GENERATE_RELEASE_ENV_FILE', path.join(dirs.out, GENERATE_RELEASE_ENV_FILE_NAME)))
    addBlock(blocks, boardInfo)
    blocks.push(`# firmware images that are added to the RADIO/ directory of the target files package
TARGET_RADIO_FILES := \\
    ${fwPaths.toSorted().join(CONT_SEPARATOR)}`)
  }

  if (sepolicyDirs !== null) {
    let lines: string[] = []
    for (let [part, sepolicyDir] of Object.entries(sepolicyDirs.dirs)) {
      lines.push(assertDefined(SEPOLICY_PARTITION_VARS[part]) + ' += ' + sepolicyDir)
    }
    for (let [part, sepolicyDir] of Object.entries(sepolicyDirs.publicDirs)) {
      lines.push(assertDefined(SEPOLICY_PUBLIC_PARTITION_VARS[part]) + ' += ' + sepolicyDir)
    }
    lines.push('SELINUX_IGNORE_NEVERALLOWS := true')
    addBlock(blocks, lines)
  }

  blocks.push(
    '# needed for overriding AOSP-available files with extracted prebuilts\n' + 'BUILD_BROKEN_DUP_RULES := true',
  )

  blocks.push(
    '# needed for partially backporting multi-partition libraries\n' +
      'BUILD_BROKEN_ELF_PREBUILT_PRODUCT_COPY_FILES := true',
  )

  await fs.writeFile(path.join(dirs.out, 'BoardConfig.mk'), finishBlocks(blocks))
}

export async function genProductsMakefile(productName: string, dirs: VendorDirectories) {
  let blocks = startBlocks()
  blocks.push(`PRODUCT_MAKEFILES += $(LOCAL_DIR)/${productName}.mk`)
  await fs.writeFile(path.join(dirs.out, 'AndroidProducts.mk'), finishBlocks(blocks))
}

function makeKvLine(k: string, v: string) {
  return `${k} := ${v}`
}

export function getFrameworkResStableIdsPath(dirs: VendorDirectories) {
  return path.join(dirs.out, 'framework-res-stable-ids.txt')
}
