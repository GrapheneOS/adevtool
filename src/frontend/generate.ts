import assert from 'assert'
import { promises as fs } from 'fs'
import path from 'path'

import { GENERATE_RELEASE_ENV_FILE_NAME, VendorDirectories } from '../blobs/build'
import { ApkSigningMode, BlobEntry, blobNeedsSoong } from '../blobs/entry'
import { listPart, PartPath, PseudoPath } from '../blobs/file-list'
import { generateImsCarrierConfig } from '../blobs/ims-carrier-config'
import {
  BASEBAND_VERSION_PROP,
  BOOTLOADER_VERSION_PROP,
  loadPartitionProps,
  OrderedPropFiles,
  PartitionProps,
  stringifySysProp,
} from '../blobs/props'
import {
  blobToFileCopy,
  BuildSystemPackages,
  genBoardMakefile,
  genModulesMakefile,
  genProductMakefile,
  sanitizeBasename,
} from '../build/make'
import {
  blobToSoongModule,
  odmFilesToSoongModules,
  serializeBlueprint,
  SharedLibraryModule,
  SoongModule,
  SPECIAL_FILE_EXTENSIONS,
  symlinkToSoongModule,
  TYPE_SHARED_LIBRARY,
} from '../build/soong'
import { DeviceConfig, GenerateReleaseEnvValue, getExcludedPackages } from '../config/device'
import { Filters, filterValue } from '../config/filters'
import { getHostBinPath } from '../config/paths'
import { parseSystemState, SystemState } from '../config/system-state'
import { extractFactoryFirmware, writeFirmwareImages } from '../images/firmware'
import { extractMotoFirmware } from '../images/moto'
import { BriefApkInfo } from '../processor/apk-processor'
import { SystemServerClasspathJar } from '../processor/classpath'
import { generateGservicesFlags } from '../processor/gservices-flags'
import { getCertDigests, SepolicyDirs } from '../processor/sepolicy'
import { SYSCONFIG_DIR_NAMES } from '../processor/sysconfig'
import { VintfPaths } from '../processor/vintf'
import { getBriefPackageInfo } from '../util/aapt2'
import { assertDefined, filterAsync, mapGet } from '../util/data'
import { EntryFilter2Cmd, filterEntries2, FilterResult } from '../util/exact-filter'
import { isFile, listFilesRecursive, readFile } from '../util/fs'
import { log } from '../util/log'
import { ALL_SYS_PARTITIONS, Partition, PathResolver } from '../util/partitions'
import { BASE_FIRMWARE_DIR, UNPACKED_APEXES_DIR_NAME } from './source'

export interface PropResults {
  stockProps: PartitionProps
  missingProps?: PartitionProps
  orderedPropFiles: OrderedPropFiles

  missingOtaParts: Array<string>
}

export async function loadCustomState(config: DeviceConfig, customSrc: string) {
  let path: string
  let deviceSrc = `${customSrc}/${config.device.name}.json`
  if (await isFile(deviceSrc)) {
    path = deviceSrc
  } else {
    if (!(await isFile(customSrc))) {
      throw new Error('missing file: ' + customSrc)
    }
    path = customSrc
  }
  return parseSystemState(await readFile(path))
}

export interface EnumerateFilesResult {
  apkInfos: BriefApkInfo[]
}

export async function enumerateFilesForCollectState(
  baseFileList: { [part: string]: string[] },
  pathResolver: PathResolver,
) {
  let namedEntries = new Map<PseudoPath, BlobEntry>()

  for (let partition of ALL_SYS_PARTITIONS) {
    let allPartFiles = await listPart(partition, pathResolver)
    if (allPartFiles === null) {
      continue
    }

    let baseRelPaths = new Set(baseFileList[partition] ?? [])

    for (let partPath of allPartFiles) {
      if (baseRelPaths.has(partPath.relPath)) {
        continue
      }
      let pseudoPath = partPath.asPseudoPath()
      let entry = {
        partPath,
      } as BlobEntry
      namedEntries.set(pseudoPath, entry)
    }
  }
  return namedEntries
}

export async function enumerateFiles(
  config: DeviceConfig,
  filters: Filters,
  inclusionFilters: Filters | null,
  namedEntries: Map<PseudoPath, BlobEntry>,
  excludedFiles: { [part: string]: string[] } | null,
  pathResolver: PathResolver,
  sdkVersion: string,
): Promise<EnumerateFilesResult> {
  let unknownPaths: PartPath[] = []
  let excludedPackages = getExcludedPackages(config)
  let apkPaths: string[] = []

  let aapt2 = await getHostBinPath('aapt2')

  let allPartFilesMap = new Map<Partition, PartPath[]>()

  for (let partition of ALL_SYS_PARTITIONS) {
    let allPartFiles = await listPart(partition, pathResolver)
    if (allPartFiles === null) {
      continue
    }
    allPartFilesMap.set(partition, allPartFiles)
    for (let filePath of allPartFiles) {
      if (
        filePath.relPath.endsWith('.apk') &&
        !filePath.relPath.startsWith('overlay/') &&
        !(filePath.relPath === 'framework/framework-res.apk' && filePath.partition === Partition.System)
      ) {
        apkPaths.push(filePath.resolve(pathResolver))
      }
    }
  }

  for await (let filePath of listFilesRecursive(path.join(pathResolver.basePath, UNPACKED_APEXES_DIR_NAME))) {
    if (filePath.endsWith('.apk')) {
      apkPaths.push(filePath)
    }
  }

  let packageInfos = new Map(
    await Promise.all(
      apkPaths.map(async apkPath => {
        return [
          apkPath,
          {
            briefPackageInfo: await getBriefPackageInfo(aapt2, sdkVersion, apkPath),
            apkPath,
          } as BriefApkInfo,
        ] as [string, BriefApkInfo]
      }),
    ),
  )

  let etcExclusions = new Set(['selinux', 'vintf', ...SYSCONFIG_DIR_NAMES])

  for (let [partition, allPartFiles] of allPartFilesMap.entries()) {
    let excludedPartFiles = new Set<string>(excludedFiles !== null ? (excludedFiles[partition] ?? []) : [])

    if (pathResolver.overlay !== undefined) {
      let fileOverlays = pathResolver.overlay.fileOverlays[partition]
      if (fileOverlays !== undefined) {
        for (let relPath of fileOverlays) {
          excludedPartFiles.delete(relPath)
        }
      }
    }

    if (partition === Partition.Recovery) {
      // prebuilt librecovery_ui_ext includes additional proprietary code
      excludedPartFiles.delete('system/lib64/librecovery_ui_ext.so')
    }

    if (config.device.name === 'wukong' && partition === Partition.Vendor) {
      // Qualcomm's display, audio and power HALs embed the stock TinyXML2
      // class layout. Keep its other vendor client on the same ABI too.
      excludedPartFiles.delete('lib64/libtinyxml2.so')
      excludedPartFiles.delete('lib64/libeffectsconfig.so')
    }

    let filteredPartPaths = await filterAsync(allPartFiles, async partPath => {
      // filter out files that have special handling
      let relPath = partPath.relPath
      if (relPath.startsWith('etc/')) {
        let components = relPath.split('/', 3)
        // QSPA overrides are stored under a subdirectory, outside the active manifest fragments.
        let qspa = partition === Partition.Vendor && relPath.startsWith('etc/vintf/manifest/qspa/')
        if (!qspa && etcExclusions.has(components[1])) {
          return false
        }
      } else if (relPath.startsWith('overlay/')) {
        return false
      }

      if (excludedPartFiles.has(relPath)) {
        return false
      }

      if (excludedPackages.size > 0 && relPath.endsWith('.apk')) {
        let pkgName = (await getBriefPackageInfo(aapt2, sdkVersion, partPath.resolve(pathResolver))).packageName
        if (excludedPackages.has(pkgName)) {
          return false
        }
      }

      return filterValue(filters, partPath.asPseudoPath())
    })

    for (let partPath of filteredPartPaths) {
      let pseudoPath = partPath.asPseudoPath()
      if (inclusionFilters !== null && !filterValue(inclusionFilters, pseudoPath)) {
        if (!pseudoPath.endsWith('.apk')) {
          // unknown APKs are handled by APK processor
          unknownPaths.push(partPath)
        }
      }
      let entry = {
        partPath,
      } as BlobEntry
      if (config.device.name === 'wukong' && pseudoPath === 'vendor/bin/rkp_factory_extraction_tool64') {
        // AOSP already owns the Soong symbols path for this executable.
        entry.disableSoong = true
      }
      if (pseudoPath.endsWith('.apk')) {
        entry.apkInfo = mapGet(packageInfos, partPath.resolve(pathResolver)).briefPackageInfo
      }
      namedEntries.set(pseudoPath, entry)
    }
  }
  if (unknownPaths.length > 0) {
    unknownPaths.sort()

    let entries = await Promise.all(
      unknownPaths.map(async p => {
        if (!p.relPath.endsWith('.apk')) {
          return p.asPseudoPath()
        }
        let packageName = (await getBriefPackageInfo(aapt2, sdkVersion, p.resolve(pathResolver))).packageName
        return p.asPseudoPath() + ' | ' + packageName
      }),
    )
    log(`included unknown files:`)
    for (let e of entries) {
      log('      - ' + e)
    }
  }

  return { apkInfos: Array.from(packageInfos.values()) }
}

export async function updatePresigned(entries: BlobEntry[], pathResolver: PathResolver, sdkVersion: string) {
  let platformSignedApk = pathResolver.resolve(Partition.System, 'framework/framework-res.apk')
  let releasekeyCertSignedApk = pathResolver.resolve(Partition.System, 'app/BookmarkProvider/BookmarkProvider.apk')

  let apks = new Map<string, BlobEntry>()
  entries
    .filter(e => path.extname(e.partPath.relPath) === '.apk')
    .forEach(entry => {
      let apkPath = entry.partPath.resolve(pathResolver)
      apks.set(apkPath, entry)
    })
  let apksToProcess = [platformSignedApk, releasekeyCertSignedApk, ...apks.keys()]
  let digests = await getCertDigests(apksToProcess, sdkVersion)

  let platformCertDigest = mapGet(digests, platformSignedApk)
  let releasekeyDigest = mapGet(digests, releasekeyCertSignedApk)

  for (let [apkPath, entry] of apks.entries()) {
    let certDigest = mapGet(digests, apkPath)
    if (certDigest === platformCertDigest) {
      entry.apkSigningMode = ApkSigningMode.RESIGN_WITH_PLATFORM_CERT
    } else if (certDigest === releasekeyDigest) {
      entry.apkSigningMode = ApkSigningMode.RESIGN_WITH_RELEASEKEY_CERT
    } else {
      entry.apkSigningMode = ApkSigningMode.DO_NOT_RESIGN
    }
  }
}

type SysProp = {
  key: string
  value: string
}

function filterProps(partProps: PartitionProps, exclusions: Set<string>, inclusions: Set<string>) {
  let filteredPartProps: PartitionProps = new Map<string, Map<string, string>>()
  for (let [part, props] of partProps.entries()) {
    let cmd = {
      entries: Array.from(props.entries()).map(([key, value]) => [
        stringifySysProp(key, value),
        { key, value } as SysProp,
      ]),
      process(_: string, sysProp: SysProp) {
        if (exclusions.has(sysProp.key)) {
          return FilterResult.EXCLUDE
        }
        if (inclusions.has(sysProp.key)) {
          return FilterResult.INCLUDE
        }
        return FilterResult.UNKNOWN_ENTRY
      },
      exclusions,
      inclusions,
      unknownEntriesMessagePrefix: `included unknown ${part} sysprops:`,
      yamlPath: [''],
    } as EntryFilter2Cmd<SysProp>
    let filteredProps = new Map<string, string>()
    for (let [, sysProp] of filterEntries2(cmd).entries) {
      filteredProps.set(sysProp.key, sysProp.value)
    }
    filteredPartProps.set(part, filteredProps)
  }
  return filteredPartProps
}

export async function processProps(
  config: DeviceConfig,
  customState: SystemState | null,
  pathResolver: PathResolver,
  isForPrepModule: boolean = false,
) {
  let exclusions = new Set(config.sysprop_exclusions)
  if (customState !== null) {
    Array.from(customState.partitionProps.values()).forEach(map =>
      Array.from(map.entries()).forEach(([k, v]) => {
        exclusions.add(stringifySysProp(k, v))
      }),
    )
  }

  let inclusions = new Set(config.sysprop_inclusions)

  let orderedPropFiles: OrderedPropFiles = new Map()
  let stockProps = await loadPartitionProps(
    pathResolver,
    config,
    isForPrepModule,
    customState === null ? undefined : orderedPropFiles,
  )

  let missingProps = customState !== null ? filterProps(stockProps, exclusions, inclusions) : undefined

  // A/B OTA partitions
  let stockOtaParts = assertDefined(getAbOtaPartitions(stockProps, config.device.vendor))
  let customOtaParts =
    customState !== null ? new Set(getAbOtaPartitions(customState.partitionProps) ?? []) : new Set<string>()
  let missingOtaParts = stockOtaParts.filter(p => !customOtaParts.has(p) && filterValue(config.filters.partitions, p))

  return {
    stockProps,
    missingProps,
    orderedPropFiles,
    missingOtaParts,
  } as PropResults
}

export function getSdkVersion(propResults: PropResults) {
  return mapGet(mapGet(propResults.stockProps, Partition.System), 'ro.build.version.sdk')
}

export function getAbOtaPartitions(props: PartitionProps, vendor?: string): string[] | undefined {
  // Motorola's product property only lists the partitions built with the system image.
  if (vendor === 'moto') {
    return props.get(Partition.Vendor)?.get('ro.vendor.build.ab_ota_partitions')?.split(',')
  }
  return props.get(Partition.Product)?.get('ro.product.ab_ota_partitions')?.split(',')
}

export async function extractFirmware(
  config: DeviceConfig,
  dirs: VendorDirectories,
  props: PropResults,
  pathResolver: PathResolver,
) {
  let fwImages =
    config.device.vendor === 'moto'
      ? await extractMotoFirmware(path.join(pathResolver.basePath, BASE_FIRMWARE_DIR), props.missingOtaParts)
      : await extractFactoryFirmware(config, props.stockProps, pathResolver)
  return await writeFirmwareImages(fwImages, dirs.firmware)
}

function nameDepKey(entry: BlobEntry) {
  let ext = path.extname(entry.partPath.relPath)
  return `${ext == '.xml' ? 1 : 0}${entry.partPath.asPseudoPath()}`
}

// init registers this file's actions before processing its imports. Mount firmware
// before init.qti.kernel.rc starts vendor.modprobe and init.mmi.rc waits for SKU detection.
export function moveWukongFirmwareMount(rc: string) {
  let early = 'on early-init\n'
  let setup =
    '    wait /dev/block/platform/soc/${ro.boot.bootdevice}\n' +
    '    symlink /dev/block/platform/soc/${ro.boot.bootdevice} /dev/block/bootdevice\n'
  let mount = '    mount_all /vendor/etc/fstab.qcom --early\n'
  for (let block of [early, setup, mount]) {
    assert(rc.split(block).length === 2, `Unexpected wukong init.target.rc layout for ${block.trim()}`)
  }
  return rc
    .replace(setup, '')
    .replace(mount, '')
    .replace(early, early + setup + mount)
}

export async function generateBuildFiles(
  config: DeviceConfig,
  dirs: VendorDirectories,
  entries: BlobEntry[],
  buildPkgs: BuildSystemPackages[],
  propResults: PropResults,
  systemServerCpJars: SystemServerClasspathJar[],
  fwPaths: string[] | null,
  vintfPaths: Map<string, VintfPaths> | null,
  sepolicyDirs: SepolicyDirs | null,
  pathResolver: PathResolver,
  customState: SystemState | null,
) {
  // Re-sort entries to give priority to explicit named dependencies in name
  // conflict resolution. XMLs are also de-prioritized because they have
  // filename_from_src.
  entries = entries.toSorted((a, b) => nameDepKey(a).localeCompare(nameDepKey(b)))

  // Fast lookup for other arch libs
  let entrySrcPaths = new Set(entries.map(e => e.partPath.asPseudoPath()))

  // Create Soong modules, Make rules, and symlink modules
  let copyFiles: string[] = []
  let odmFiles: PartPath[] = []
  let symlinkModules = new Map<string, SoongModule>()
  let namedModules = new Map<string, SoongModule>()
  let apexNames = new Set<string>()

  // Conflict resolution: all candidate modules with the same name, plus counters
  let conflictModules = new Map<string, SoongModule[]>()
  let conflictCounters = new Map<string, number>()

  let dexOnlyLibraries = new Set(
    entries
      .filter(entry => entry.partPath.relPath.endsWith('.jar'))
      .map(entry => path.basename(entry.partPath.relPath, '.jar')),
  )

  let multiPartLibraries = new Set<string>()
  {
    let libs = new Set<string>()
    for (let entry of entries) {
      let relPath = entry.partPath.relPath
      if (!relPath.endsWith('.so')) {
        if (relPath.endsWith('.apex')) {
          let apexName = path.basename(entry.partPath.relPath)
          assert(!apexNames.has(apexName), apexName)
          apexNames.add(apexName)
        }
        continue
      }

      if (libs.has(relPath)) {
        let name = path.basename(relPath).slice(0, -'.so'.length)
        multiPartLibraries.add(name)
      } else {
        libs.add(relPath)
      }
    }
  }

  entryLoop: for (let entry of entries) {
    if (entry.partPath.partition === Partition.Recovery) {
      switch (entry.partPath.relPath) {
        // handled by TARGET_RECOVERY_FSTAB
        case 'system/etc/recovery.fstab':
        // handled by TARGET_RECOVERY_WIPE
        case 'system/etc/recovery.wipe':
          continue
      }
    }

    let ext = path.extname(entry.partPath.relPath)
    let pathParts = entry.partPath.relPath.split('/')
    let srcPath = entry.partPath.resolve(pathResolver)
    let stat = await fs.lstat(srcPath)

    if (stat.isSymbolicLink()) {
      // Symlink -> Soong install_symlink module, regardless of file extension

      let targetPath = await fs.readlink(srcPath)
      let baseModuleName = `symlink__${sanitizeBasename(entry.partPath.relPath)}`
      let moduleName = baseModuleName
      for (let num = 2; symlinkModules.has(moduleName); ++num) {
        moduleName = `${baseModuleName}__${num}`
      }

      symlinkModules.set(moduleName, symlinkToSoongModule(moduleName, config.device.vendor, entry.partPath, targetPath))
      continue
    } else if (blobNeedsSoong(entry, ext)) {
      // Named dependencies -> Soong blueprint

      // Module name = file name, excluding extension if it was used
      let baseExt = SPECIAL_FILE_EXTENSIONS.has(ext) ? ext : undefined
      let name = path.basename(entry.partPath.relPath, baseExt)
      if (baseExt === '.so' && entry.partPath.partition !== Partition.Vendor && multiPartLibraries.has(name)) {
        // same-name libraries can be present on more than one partition, suffix module name of non-vendor/ libraries
        // with partition name to avoid duplicate module definitions
        name = `${name}.${entry.partPath.partition}`
      }
      let resolvedName = name

      // If already exists: skip if it's the other arch variant of a library in
      // the same partition AND has the same name (incl. ext), otherwise rename the
      // module to avoid conflict
      if (namedModules.has(name)) {
        for (let conflictModule of conflictModules.get(name)!) {
          if (
            conflictModule._type == TYPE_SHARED_LIBRARY &&
            (conflictModule as SharedLibraryModule).compile_multilib == 'both' &&
            conflictModule._entry?.partPath.relPath.split('/').at(-1) == pathParts.at(-1)
          ) {
            // Same partition = skip arch variant
            if (conflictModule._entry?.partPath.partition === entry.partPath.partition) {
              continue entryLoop
            }
          }
        }

        // Increment conflict counter and append to name
        let conflictNum = (conflictCounters.get(name) ?? 1) + 1
        conflictCounters.set(name, conflictNum)
        resolvedName += `__${conflictNum}`
      }

      if (entry.partPath.relPath.endsWith('.so') && entry.partPath.partition === Partition.Vendor) {
        copyFiles.push(blobToFileCopy(entry, dirs.proprietary))
        continue
      }

      let module = blobToSoongModule(
        config,
        resolvedName,
        ext,
        config.device.vendor,
        entry,
        entrySrcPaths,
        dexOnlyLibraries,
      )
      namedModules.set(resolvedName, module)

      // Save all conflicting modules for conflict resolution
      if (conflictModules.get(name)?.push(module) === undefined) {
        conflictModules.set(name, [module])
      }
      continue
    }

    // Other files -> Kati Makefile

    if (config.device.name === 'wukong' && entry.partPath.asPseudoPath() === 'vendor/etc/init/hw/init.target.rc') {
      let stock = path.join(dirs.proprietary, entry.partPath.asPseudoPath())
      let patched = path.join(dirs.out, 'init.target.rc')
      await fs.writeFile(patched, moveWukongFirmwareMount(await readFile(srcPath)))
      let src = `$(if $(filter true,$(USE_STOCK_KERNEL)),${stock},${patched})`
      copyFiles.push(`${src}:$(TARGET_COPY_OUT_VENDOR)/${entry.partPath.relPath}`)
      continue
    }

    if (entry.partPath.partition === Partition.Odm) {
      odmFiles.push(entry.partPath)
      continue
    }

    // Simple PRODUCT_COPY_FILES line
    copyFiles.push(blobToFileCopy(entry, dirs.proprietary))
  }

  for (let module of odmFilesToSoongModules(config.device.vendor, odmFiles)) {
    let name = assertDefined(module.name)
    assert(!namedModules.has(name), name)
    namedModules.set(name, module)
  }

  let gservicesFlags = await generateGservicesFlags(config, dirs.out)

  let packages: BuildSystemPackages[] = []
  packages.push(...buildPkgs)
  if (gservicesFlags.packageNames.length > 0) {
    packages.push({
      type: 'Gservices flags',
      names: gservicesFlags.packageNames,
    })
  }
  packages.push({ type: 'file-based packages', names: Array.from(namedModules.keys()).sort() })
  if (config.extra_packages.length > 0) {
    packages.push({ type: 'extra packages', names: config.extra_packages })
  }

  if (symlinkModules.size > 0) {
    packages.push({ type: 'symlinks', names: Array.from(symlinkModules.keys()).sort() })
  }

  let writes: Promise<void>[] = []
  if (config.device.import_ims_carrier_configs) {
    writes.push(generateImsCarrierConfig(pathResolver, dirs.out))
  }

  let modules: SoongModule[] = []
  if (config.prebuilt_hidl_interfaces?.length) {
    modules.push({
      _type: 'prebuilt_hidl_interfaces',
      name: `adevtool_${config.device.name}_hidl_interfaces`,
      interfaces: config.prebuilt_hidl_interfaces,
    })
  }

  writes.push(
    fs.writeFile(
      path.join(dirs.out, 'Android.bp'),
      serializeBlueprint({
        namespace: true,
        modules,
      }),
    ),
  )

  if (namedModules.size > 0 || symlinkModules.size > 0) {
    writes.push(
      fs.writeFile(
        path.join(dirs.proprietary, 'Android.bp'),
        serializeBlueprint({
          modules: [...namedModules.values(), ...symlinkModules.values()],
        }),
      ),
    )
  }

  writes.push(genModulesMakefile(config, fwPaths, dirs))
  if (fwPaths !== null) {
    writes.push(writeGenerateReleaseEnv(config, dirs, propResults.stockProps, Array.from(apexNames)))
  }
  writes.push(genBoardMakefile(config, sepolicyDirs, propResults, fwPaths, dirs, pathResolver, customState === null))

  writes.push(
    genProductMakefile(
      config,
      packages,
      copyFiles,
      vintfPaths,
      propResults,
      systemServerCpJars,
      dirs,
      pathResolver,
      customState,
    ),
  )

  await Promise.all(writes)
}

export async function writeEnvsetupCommands(config: DeviceConfig, dirs: VendorDirectories) {
  let vars = new Map<string, string | undefined>()
  let product = config.device.name

  vars.set(`BUILD_ID_${product}`, config.device.build_id)
  vars.set(`PLATFORM_SECURITY_PATCH_${product}`, config.device.platform_security_patch_level_override)

  let cmds: string[] = []

  for (let [k, v] of vars.entries()) {
    if (v === undefined) {
      cmds.push(`unset ${k}`)
    } else {
      cmds.push(`export ${k}="${v}"`)
    }
  }
  cmds.push('')

  await fs.writeFile(path.join(dirs.out, 'cmds-for-envsetup.sh'), cmds.join('\n'))
}

export async function writeGenerateReleaseEnv(
  config: DeviceConfig,
  dirs: VendorDirectories,
  stockProps: PartitionProps,
  stockApexes: string[],
) {
  let env = new Map<string, GenerateReleaseEnvValue>(Object.entries(config.generate_release_env))

  if (config.device.vendor === 'moto') {
    // Use the version from the packaged bootloader and the stock build ID for the radio container.
    for (let file of ['bootloader.img', 'radio.img']) {
      assert(await isFile(path.join(dirs.firmware, file)), 'Missing Motorola firmware: ' + file)
    }
    let esp = await fs.readFile(path.join(dirs.firmware, 'android_esp.img'), 'latin1')
    let versions = esp.match(/MBM-[A-Za-z0-9_.-]+/g)
    assert(versions?.length === 1 && versions[0].includes(`-${config.device.name}_`), 'Unexpected MBM version')
    env.set('BOOTLOADER', versions[0])
    env.set('RADIO', config.device.build_id)
  } else {
    let vendorProps = mapGet(stockProps, Partition.Vendor)
    env.set('BOOTLOADER', mapGet(vendorProps, BOOTLOADER_VERSION_PROP).toLowerCase())
    let basebandVersion = vendorProps.get(BASEBAND_VERSION_PROP)
    if (basebandVersion !== undefined) {
      env.set('RADIO', basebandVersion.toLowerCase())
    }
  }

  // Stock OS APEXes are signed with the same keys as APEXes that are built from source
  for (let apex of stockApexes) {
    assert(/^[A-Za-z0-9_.-]+\.apex$/.test(apex), apex)
  }
  env.set('STOCK_APEXES', stockApexes.toSorted().join(' '))

  let cmds: string[] = []

  for (let name of Array.from(env.keys()).sort()) {
    let value = env.get(name)
    if (value === null) {
      cmds.push(`unset ${name}`)
    } else {
      let quoted = "'" + String(value).replaceAll("'", "'\\''") + "'"
      cmds.push(`export ${name}=${quoted}`)
    }
  }
  cmds.push('')

  await fs.writeFile(path.join(dirs.out, GENERATE_RELEASE_ENV_FILE_NAME), cmds.join('\n'))
}
