import assert from 'assert'
import { promises as fs } from 'fs'
import path from 'path'
import util from 'util'
import { VendorDirectories } from '../blobs/build'
import { DeviceConfig, getExcludedPackagesMinusBasePackages, Sepolicy } from '../config/device'
import { getHostBinPath } from '../config/paths'
import { SystemState } from '../config/system-state'
import { assertDefined, assertNonNull, updateMultiMapObj } from '../util/data'
import { EntryFilterSpec, filterEntries, FilterResult } from '../util/exact-filter'
import { maybeStat, mkdirAndWriteFile, readFile } from '../util/fs'
import { log } from '../util/log'
import { parseLines } from '../util/parse'
import { EXT_SYS_PARTITIONS, Partition, PathResolver, REGULAR_SYS_PARTITIONS } from '../util/partitions'
import { spawnAsync, spawnAsyncStdin } from '../util/process'
import { getRootChildren, processXml, ProcessXmlCmd, stringifyXml } from '../util/xml'
import { ApkProcessorResult } from './apk-processor'

function getSepolicyDirPath(rootOutDir: string, part: Partition, isPublic: boolean = false) {
  switch (part) {
    case Partition.SystemExt:
    case Partition.Product:
      return path.join(rootOutDir, part, isPublic ? 'public' : 'private')
    default:
      assert(!isPublic)
      return path.join(rootOutDir, part)
  }
}

const EMPTY_SEPOLICY: Sepolicy = {
  contexts: {},
  mac_permissions_entries: [],
  types: {},
  typeAttrNames: [],
  cil: [],
  recoveryOnlyPolicy: [],
  disassembled: { regular: [], recovery: [] },
}

function getPartSepolicy(map: { [part: string]: Sepolicy }, partition: string) {
  let v = map[partition]
  if (v === undefined) {
    return EMPTY_SEPOLICY
  }
  return { ...EMPTY_SEPOLICY, ...v }
}

export interface SepolicyDirs {
  dirs: { [part: string]: string }
  publicDirs: { [part: string]: string }
}

export async function processSepolicy(
  deviceConfig: DeviceConfig,
  customState: SystemState,
  pathResolver: PathResolver,
  apkProcessorResult: Promise<ApkProcessorResult>,
  dirs: VendorDirectories,
) {
  let rootOutDir = path.join(dirs.out, 'sepolicy')
  let sepolicyDirs: SepolicyDirs = {
    dirs: {},
    publicDirs: {},
  }
  let apkProcResult = await apkProcessorResult
  let excludedPackages = getExcludedPackagesMinusBasePackages(deviceConfig, apkProcResult)
  let syspropExclusions = new Set(deviceConfig.sysprop_exclusions)
  let syspropInclusions = new Set(deviceConfig.sysprop_inclusions)
  let typeAttrs = new Map<string, Set<string>>()

  let definedAttrs = new Set<string>(customState.sepolicy[Partition.System].typeAttrNames)
  let definedTypes = new Set<string>()

  // Suffix of versioned platform types in vendor policy, e.g. "_202604"
  let versionedTypeSuffix = '_' + (await readPlatSepolicyVersion(pathResolver))
  let stockPublicPolicy = await loadStockPublicPolicy(pathResolver, versionedTypeSuffix)
  // system_ext and product refer to the unversioned platform policy.
  let platformCil = await readFile(path.join(getSelinuxDir(Partition.System, pathResolver), 'plat_sepolicy.cil'))
  let definitions = platformCil.split('\n').filter(line => line.startsWith('(typeattributeset ' + BASE_TYPEATTR_PREFIX))
  let platformAttrs = getBaseTypeattrs(await parseCil(Partition.System, definitions))

  for (let part of EXT_SYS_PARTITIONS) {
    let selinuxDir = getSelinuxDir(part, pathResolver)
    let exclusions = getPartSepolicy(deviceConfig.sepolicy_exclusions, part)
    let inclusions = getPartSepolicy(deviceConfig.sepolicy_inclusions, part)
    let sepolicyDirPath = getSepolicyDirPath(rootOutDir, part)
    let sepolicyPubDirPath: string | null = null
    if (part === Partition.SystemExt || part === Partition.Product) {
      sepolicyPubDirPath = getSepolicyDirPath(rootOutDir, part, true)
    }

    let customSepolicy = customState.sepolicy[part]

    let writtenAny = false
    let writtenAnyPublic = false

    let contextsJobs = (await fs.readdir(selinuxDir, { withFileTypes: true }))
      .filter(de => de.name.endsWith('_contexts'))
      .map(async de => {
        assert(de.isFile())
        let contextsFileName = de.name
        let filePath = path.join(selinuxDir, contextsFileName)

        let fileLines = parseContexts(filePath)

        let fileExclusions = new Set(
          (exclusions.contexts[contextsFileName] ?? []).concat(customSepolicy.contexts[contextsFileName] ?? []),
        )
        let fileInclusions = new Set(inclusions.contexts[contextsFileName])

        let processEntryFn: ((entry: string) => FilterResult) | undefined = undefined
        if (contextsFileName.endsWith('_seapp_contexts')) {
          processEntryFn = (entry: string) => {
            for (let part of entry.split(' ')) {
              let prefix = 'name='
              if (part.startsWith(prefix)) {
                let token = part.substring(prefix.length)
                if (token.startsWith('.')) {
                  return FilterResult.UNKNOWN_ENTRY
                }
                let processSeparator = token.indexOf(':')
                if (processSeparator == 0) {
                  return FilterResult.UNKNOWN_ENTRY
                }
                let name = processSeparator > 0 ? token.substring(0, processSeparator) : token
                if (name.includes('*')) {
                  return FilterResult.UNKNOWN_ENTRY
                }
                if (excludedPackages.has(name) || !apkProcResult.allPackageNames.has(name)) {
                  return FilterResult.EXCLUDE
                } else {
                  break
                }
              }
            }
            return FilterResult.UNKNOWN_ENTRY
          }
        } else if (contextsFileName.endsWith('_property_contexts')) {
          processEntryFn = (entry: string) => {
            let splitIdx = entry.indexOf(' ')
            assert(splitIdx > 0)
            let prop = entry.substring(0, splitIdx)
            if (syspropExclusions.has(prop)) {
              return FilterResult.EXCLUDE
            }
            if (syspropInclusions.has(prop)) {
              return FilterResult.INCLUDE
            }
            return FilterResult.UNKNOWN_ENTRY
          }
        }

        let filteredLines = filterEntries({
          process: processEntryFn,
          entries: await fileLines,
          exclusions: fileExclusions,
          inclusions: fileInclusions,
          unknownEntriesMessagePrefix: 'included unknown ' + contextsFileName + ':',
          yamlPath: ['', part, 'contexts', contextsFileName],
        })

        if (filteredLines.length > 0) {
          let name = contextsFileName
          let prefix = fileNamePrefix(part)
          if (name.startsWith(prefix + '_')) {
            name = name.slice(prefix.length + 1)
          }
          await mkdirAndWriteFile(sepolicyDirPath, name, filteredLines.join('\n'))
          writtenAny = true
        }
      })

    let typesJob = (async () => {
      let parsedCil = await parseCilFile(selinuxDir, part)
      let customTypeAttrs = customSepolicy.types
      let typeLines: string[] = []
      let privateTypeLines: string[] = []
      let hasPublicPolicy = sepolicyPubDirPath !== null
      let isPublicType = (type: string) => !hasPublicPolicy || stockPublicPolicy.types.has(type)
      let isPublicAttr = (attr: string) => !hasPublicPolicy || stockPublicPolicy.attrNames.has(attr)
      let isPublicTypeAttr = (type: string, attr: string) =>
        !hasPublicPolicy || (stockPublicPolicy.typeAttrs.get(type)?.has(attr) ?? false)
      let linesFor = (isPublic: boolean) => (isPublic ? typeLines : privateTypeLines)
      let declareAttr = (attr: string) => {
        if (!definedAttrs.has(attr)) {
          linesFor(isPublicAttr(attr)).push('attribute ' + attr + ';')
          definedAttrs.add(attr)
        }
      }
      for (let e of customSepolicy.typeAttrNames) {
        definedAttrs.add(e)
      }
      let typeSuffix = part === Partition.Vendor ? versionedTypeSuffix : null
      for (let [type, attrs] of Object.entries(parsedCil.typeAttrs)) {
        for (let attr of attrs) {
          declareAttr(attr)
        }
        let customAttrs = customTypeAttrs[type]
        let typeStr = type
        if (typeSuffix !== null && type.endsWith(typeSuffix)) {
          typeStr = type.slice(0, -typeSuffix.length)
        }
        let attrsSet = typeAttrs.get(typeStr)
        if (attrsSet === undefined) {
          attrsSet = new Set<string>()
          typeAttrs.set(typeStr, attrsSet)
          let systemAttrs = customState.sepolicy[Partition.System].types[typeStr]
          if (systemAttrs !== undefined) {
            for (let attr of systemAttrs) {
              attrsSet.add(attr)
            }
          }
        }
        if (customAttrs !== undefined) {
          for (let attr of customAttrs) {
            attrsSet.add(attr)
          }
        }
        if (attrsSet.size === 0) {
          if (
            attrs.length === 0 &&
            (customState.sepolicy[Partition.System].types[typeStr] !== undefined || definedTypes.has(typeStr))
          ) {
            continue
          }
          if (isPublicType(typeStr)) {
            let publicAttrs = attrs.filter(attr => isPublicTypeAttr(typeStr, attr))
            typeLines.push(typeDeclLine(typeStr, publicAttrs))
            for (let attr of attrs) {
              if (!publicAttrs.includes(attr)) {
                privateTypeLines.push(typeAttributeLine(typeStr, attr))
              }
            }
          } else {
            privateTypeLines.push(typeDeclLine(typeStr, attrs))
          }
          definedTypes.add(typeStr)
          for (let attr of attrs) {
            attrsSet.add(attr)
          }
        } else {
          let isPlatformType = customState.sepolicy[Partition.System].types[typeStr] !== undefined
          for (let attr of attrs) {
            if (attrsSet.has(attr)) {
              continue
            }
            attrsSet.add(attr)
            let isPublic = !hasPublicPolicy || (!isPlatformType && isPublicTypeAttr(typeStr, attr))
            linesFor(isPublic).push(typeAttributeLine(typeStr, attr))
          }
        }
      }
      for (let attr of parsedCil.typeAttrNames) {
        declareAttr(attr)
      }
      let cilLines = renameBaseTypeattrs(
        part,
        parsedCil,
        part === Partition.Vendor ? stockPublicPolicy.baseTypeattrs : platformAttrs,
      )

      let customCilLines = new Set<string>(customSepolicy.cil)

      let writes: Promise<void>[] = []
      if (typeLines.length > 0) {
        let dirPath = sepolicyPubDirPath !== null ? sepolicyPubDirPath : sepolicyDirPath
        writes.push(
          (async () => {
            await mkdirAndWriteFile(dirPath, 'types.te', typeLines.join('\n'))
            if (dirPath === sepolicyPubDirPath) {
              writtenAnyPublic = true
            }
          })(),
        )
      }
      if (privateTypeLines.length > 0) {
        assert(sepolicyPubDirPath !== null)
        writes.push(
          (async () => {
            await mkdirAndWriteFile(sepolicyDirPath, 'types.te', privateTypeLines.join('\n'))
            writtenAny = true
          })(),
        )
      }
      let filteredCilLines = cilLines.filter(l => !customCilLines.has(l))
      let cil = filteredCilLines.join('\n')

      if (cil.length > 0) {
        writes.push(
          (async () => {
            await mkdirAndWriteFile(sepolicyDirPath, 'sepolicy_ext.cil', cil)
            writtenAny = true
          })(),
        )
        if (part === Partition.Vendor) {
          let allExpr = (await parseCil(part, filteredCilLines)).allExprs
          let mapper = (token: string) => {
            if (token.endsWith(versionedTypeSuffix)) {
              return token.slice(0, -versionedTypeSuffix.length)
            }
            return token
          }
          let recoveryExtCil = allExpr.map(e => stringifyCilSexpr(e as unknown[], mapper)).join('\n')
          writes.push(mkdirAndWriteFile(sepolicyDirPath, 'sepolicy_ext_recovery.cil', recoveryExtCil))
        }
      }
      await Promise.all(writes)
    })()

    let sepolicyExtJob = (async () => {
      if (part !== Partition.Vendor) {
        return
      }
      let disassembled = await disassemblePolicy(pathResolver)
      let custom = assertDefined(customSepolicy.disassembled)
      let excludedRecovery = new Set(custom.recovery.concat(exclusions.recoveryOnlyPolicy))
      let recoveryBody = disassembled.recovery
        .filter(e => !excludedRecovery.has(e))
        // dispol prints filename transitions without the quotes required by checkpolicy.
        .map(line => line.replace(/^(type_transition \S+ \S+ :\S+ \S+) ([^";]+);$/, '$1 "$2";'))
        .join('\n')
      let recovery = 'recovery_only(`\n' + recoveryBody + "\n')"
      await mkdirAndWriteFile(sepolicyDirPath, 'recovery_sepolicy_ext.te', recovery)
      writtenAny = true
    })()

    let macPermsJob = (async () => {
      let macPermissionsExclusions = new Set(
        exclusions.mac_permissions_entries.concat(customSepolicy.mac_permissions_entries ?? []),
      )
      let macPermissionsInclusions = new Set(inclusions.mac_permissions_entries)

      let cmd = {
        xmlFilePath: path.join(selinuxDir, fileNamePrefix(part) + '_mac_permissions.xml'),
        allowedRootElementNames: ['policy'],
        rootElementPrefilter: PLATFORM_SEINFO_FILTER,
        dstDirPath: sepolicyDirPath,
        dstFileName: 'mac_permissions.xml',
        dstFileHeader: '<?xml version="1.0" encoding="iso-8859-1"?>\n',
        filterSpec: {
          exclusions: macPermissionsExclusions,
          inclusions: macPermissionsInclusions,
          unknownEntriesMessagePrefix: 'included unknown mac_permissions entries:',
          yamlPath: ['', part, 'mac_permissions_entries'],
        } as EntryFilterSpec,
      } as ProcessXmlCmd
      if ((await processXml(cmd)).length > 0) {
        writtenAny = true
      }
    })()

    let bugMapJob = (async () => {
      let names = ['bug_map', 'selinux_denial_metadata']
      for (let name of names) {
        let filePath = path.join(selinuxDir, name)
        let stat = await maybeStat(filePath)
        if (stat !== null && stat.size > 0) {
          assert(stat.isFile(), filePath)
          await fs.mkdir(sepolicyDirPath, { recursive: true })
          await fs.copyFile(filePath, path.join(sepolicyDirPath, 'bug_map'))
          writtenAny = true
          break
        }
      }
    })()

    await Promise.all(contextsJobs.concat(...[macPermsJob, typesJob, sepolicyExtJob, bugMapJob]))

    if (writtenAny) {
      sepolicyDirs.dirs[part] = sepolicyDirPath
    }
    if (writtenAnyPublic) {
      sepolicyDirs.publicDirs[part] = assertNonNull(sepolicyPubDirPath)
    }
  }
  return sepolicyDirs
}

const PLATFORM_SEINFO_FILTER = (el: Record<string, unknown>) => {
  for (let child of el.signer as Record<string, unknown>[]) {
    if (child.seinfo !== undefined) {
      let seinfo = assertDefined((child[':@'] as Record<string, string>)['@_value'])
      if (seinfo === 'platform') {
        return false
      }
    }
  }
  return true
}

interface ParsedCil {
  types: string[]
  typeAttrNames: string[]
  typeAttrs: { [type: string]: string[] }
  otherExprs: unknown[][]
  allExprs: unknown[]
}

function fileNamePrefix(part: Partition) {
  return part === Partition.System ? 'plat' : part
}

async function parseCilFile(selinuxDir: string, part: Partition) {
  let cilFilePath = path.join(selinuxDir, fileNamePrefix(part) + '_sepolicy.cil')
  return parseCil(part, (await readFile(cilFilePath)).split('\n'))
}

const BASE_TYPEATTR_PREFIX = 'base_typeattr_'

async function parseCil(partition: Partition, cil: string[]) {
  let parser = await require('s-expression')

  let typeattrExprs: unknown[][] = []
  let otherExprs: unknown[][] = []
  let allExprs: unknown[][] = []
  let types: string[] = []
  let typeAttrNames: string[] = []
  let partitionTypeAttrPrefix = `${partition}_typeattr_`
  for (let line of cil) {
    if (line.length == 0 || line.startsWith(';')) {
      continue
    }
    let expr = parser(line) as string[]
    assert(expr !== undefined, line)
    allExprs.push(expr)
    switch (expr[0]) {
      case 'type':
        assert(expr.length === 2)
        types.push(expr[1])
        break
      case 'typeattributeset': {
        assert(expr.length === 3)
        let attr = expr[1]
        if (attr.startsWith(partitionTypeAttrPrefix) || attr.startsWith(BASE_TYPEATTR_PREFIX)) {
          otherExprs.push(expr)
        } else {
          typeattrExprs.push(expr)
        }
        break
      }
      case 'typeattribute': {
        assert(expr.length === 2)
        let name = expr[1]
        if (!name.startsWith(partitionTypeAttrPrefix) && !name.startsWith(BASE_TYPEATTR_PREFIX)) {
          typeAttrNames.push(name)
        } else {
          otherExprs.push(expr)
        }
        break
      }
      case 'roletype':
        assert(expr.length === 3)
        continue
      case 'neverallow':
      case 'neverallowx':
      case 'expandtypeattribute':
        continue
      default:
        otherExprs.push(expr)
        break
    }
  }

  let typesSet = new Set<string>(types)

  let typeAttrs: { [name: string]: string[] } = {}

  for (let type of types) {
    typeAttrs[type] = []
  }

  for (let expr of typeattrExprs) {
    let attr = expr[1] as string
    assert(!attr.startsWith(BASE_TYPEATTR_PREFIX))
    assert(Array.isArray(expr[2]))
    for (let domain of expr[2]) {
      updateMultiMapObj(typeAttrs, domain, attr)
    }
  }

  return { types, typeAttrNames, typeAttrs, otherExprs, allExprs } as ParsedCil
}

function getSelinuxDir(part: Partition, pathResolver: PathResolver) {
  return pathResolver.resolve(part, 'etc/selinux')
}

async function readPlatSepolicyVersion(pathResolver: PathResolver) {
  let version = await readFile(path.join(getSelinuxDir(Partition.Vendor, pathResolver), 'plat_sepolicy_vers.txt'))
  assert(version.endsWith('\n'), version)
  version = version.slice(0, -1)
  assert(!version.includes('\n'), version)
  return version
}

// Public policy of the stock OS that is exported to the vendor policy, i.e. the combined platform, system_ext and
// product public policy. Based on the versioned public policy (vendor/etc/selinux/plat_pub_versioned.cil)
interface StockPublicPolicy {
  baseTypeattrs: Map<string, unknown[]>
  // unversioned names of public types
  types: Set<string>
  attrNames: Set<string>
  // unversioned public type name -> type attributes that are assigned to it by the public policy
  typeAttrs: Map<string, Set<string>>
}

function getBaseTypeattrs(parsedCil: ParsedCil) {
  let attrs = new Map<string, unknown[]>()
  for (let expr of parsedCil.otherExprs) {
    if (expr[0] === 'typeattributeset' && (expr[1] as string).startsWith(BASE_TYPEATTR_PREFIX)) {
      attrs.set(expr[1] as string, expr)
    }
  }
  return attrs
}

async function loadStockPublicPolicy(pathResolver: PathResolver, versionedTypeSuffix: string) {
  let filePath = path.join(getSelinuxDir(Partition.Vendor, pathResolver), 'plat_pub_versioned.cil')
  let parsedCil = await parseCil(Partition.Vendor, (await readFile(filePath)).split('\n'))
  let res: StockPublicPolicy = {
    baseTypeattrs: getBaseTypeattrs(parsedCil),
    types: new Set<string>(),
    attrNames: new Set<string>(parsedCil.typeAttrNames.filter(name => !name.endsWith(versionedTypeSuffix))),
    typeAttrs: new Map<string, Set<string>>(),
  }
  for (let [type, attrs] of Object.entries(parsedCil.typeAttrs)) {
    if (type.endsWith(versionedTypeSuffix)) {
      // versioned type in an attribute set, e.g. (typeattributeset domain (... foo_202604 ...))
      let unversionedType = type.slice(0, -versionedTypeSuffix.length)
      res.typeAttrs.set(unversionedType, new Set(attrs.filter(attr => !attr.endsWith(versionedTypeSuffix))))
    } else if (attrs.includes(type + versionedTypeSuffix)) {
      // versioned type declaration, e.g. (typeattributeset foo_202604 (foo))
      res.types.add(type)
    }
  }
  assert(res.types.size > 0, filePath)
  return res
}

function typeDeclLine(type: string, attrs: string[]) {
  return 'type ' + type + (attrs.length > 0 ? ', ' + attrs.join(', ') : '') + ';'
}

function typeAttributeLine(type: string, attr: string) {
  return 'typeattribute ' + type + ' ' + attr + ';'
}

export async function loadSepolicy(pathResolver: PathResolver) {
  let partJobs = Array.from(REGULAR_SYS_PARTITIONS).map(async part => {
    let selinuxDir = getSelinuxDir(part, pathResolver)
    let contextsJob = (await fs.readdir(selinuxDir, { withFileTypes: true }))
      .filter(de => de.name.endsWith('_contexts'))
      .map(async de => {
        assert(de.isFile())
        let contextsFileName = de.name
        let filePath = path.join(selinuxDir, contextsFileName)

        return [contextsFileName, await parseContexts(filePath)]
      })

    let macPermsJob = (async () => {
      let name = fileNamePrefix(part) + '_mac_permissions.xml'
      let filePath = path.join(selinuxDir, name)
      return getRootChildren(await readFile(filePath), ['policy'])
        .rootChildren.filter(e => PLATFORM_SEINFO_FILTER(e as Record<string, unknown>))
        .map(el => stringifyXml([el]))
    })()

    let parsedCilJob = parseCilFile(selinuxDir, part)

    let contextsArr = (await Promise.all(contextsJob)) as [string, string[]][]
    let contexts: { [fileName: string]: string[] } = {}
    for (let [fileName, fileLines] of contextsArr) {
      contexts[fileName] = fileLines
    }
    let parsedCil = await parsedCilJob

    let disassembled = part === Partition.Vendor ? await disassemblePolicy(pathResolver) : undefined

    let config = {
      types: parsedCil.typeAttrs,
      typeAttrNames: parsedCil.typeAttrNames,
      cil: parsedCil.allExprs.map(e => stringifyCilSexpr(e as unknown[], null)),
      contexts,
      mac_permissions_entries: await macPermsJob,
      disassembled,
    } as Sepolicy
    return [part, config]
  })
  let partState = (await Promise.all(partJobs)) as [Partition, Sepolicy][]
  let res: { [part: string]: Sepolicy } = {}
  for (let [part, config] of partState) {
    res[part as string] = config
  }
  return res
}

export interface DisassembledSepolicy {
  regular: string[] | null
  recovery: string[]
}

async function disassemblePolicy(pathResolver: PathResolver) {
  let policy = path.join(getSelinuxDir(Partition.Odm, pathResolver), 'precompiled_sepolicy')
  if (!(await maybeStat(policy))?.isFile()) {
    policy = path.join(getSelinuxDir(Partition.Vendor, pathResolver), 'precompiled_sepolicy')
  }
  let [regular, recovery] = await Promise.all([
    disassemblePolicyFile(policy),
    disassemblePolicyFile(pathResolver.resolve(Partition.Recovery, 'sepolicy')),
  ])

  let regularSet = new Set(regular)
  recovery = recovery.filter(e => !regularSet.has(e))
  // regular.sort()
  recovery.sort()
  return { regular: null, recovery } as DisassembledSepolicy
}

async function disassemblePolicyFile(filePath: string) {
  // return (await spawnAsync(await getHostBinPath('dispol'), ['-a', 'A1F', filePath]))
  return (await spawnAsync(await getHostBinPath('dispol'), ['-a', '1F', filePath]))
    .split('\n')
    .filter(l => l !== '' && l !== 'filename_trans rules:')
    .map(l => l.trim())
}

async function parseContexts(filePath: string) {
  let file = await readFile(filePath)
  return Array.from(parseLines(file)).map(line => line.replaceAll(/\s+/g, ' '))
}

export async function getCertDigests(apkPaths: string[], sdkVersion: string) {
  let stdout = await spawnAsyncStdin(
    await getHostBinPath('apksigner'),
    ['print-certs', '--min-sdk-version', sdkVersion, '--max-sdk-version', sdkVersion],
    Buffer.from(apkPaths.join('\n'), 'utf-8'),
  )
  let res = stdout.split('\n')
  assert(res.length === apkPaths.length)

  let map = new Map<string, string>()
  for (let i = 0; i < apkPaths.length; ++i) {
    map.set(apkPaths[i], res[i])
  }
  return map
}

function renameBaseTypeattrs(partition: Partition, cil: ParsedCil, platformAttrs: Map<string, unknown[]>) {
  let map = new Map<string, string>()

  let index = 0

  let partitionTypeAttrPrefix = `${partition}_typeattr_`

  for (let expr of cil.otherExprs) {
    if (expr[0] === 'typeattribute') {
      assert(expr.length === 2)
      let name = expr[1] as string
      // assert(name.startsWith(BASE_TYPEATTR_PREFIX))
      if (!name.startsWith(partitionTypeAttrPrefix) && !name.startsWith(BASE_TYPEATTR_PREFIX)) {
        log('unexpected attr: ' + util.inspect(expr, false, 100))
        continue
      }
      assert(!map.has(name))
      map.set(name, `base_adevtool_${partition}_typeattr_` + index)
      index += 1
    }
  }

  // Device rules can reference anonymous attributes declared in platform policy.
  // Their numbers are local to the stock build. Import just the referenced expressions
  // under local names so version_policy doesn't version the generated names a second time.
  let imported = new Set<string>()
  let mapper = (token: string) => {
    if (!map.has(token) && platformAttrs.has(token)) {
      map.set(token, `base_adevtool_${partition}_typeattr_` + index++)
      imported.add(token)
    }
    return map.get(token) ?? token
  }
  let lines = cil.otherExprs.map(e => stringifyCilSexpr(e, mapper))
  for (let name of imported) {
    lines.push(`(typeattribute ${map.get(name)})`)
    lines.push(stringifyCilSexpr(assertDefined(platformAttrs.get(name)), mapper))
  }
  return lines
}

const CIL_SYMBOL_REGEX = new RegExp('^[a-zA-Z0-9.@=/\\-_$%+!|&ˆ:]+$')

function stringifyCilSexpr(obj: unknown[], mapper: ((token: string) => string) | null) {
  let s = '('
  let first = true
  for (let entry of obj) {
    if (!first) {
      s += ' '
    }
    if (Array.isArray(entry)) {
      s += stringifyCilSexpr(entry, mapper)
    } else {
      let token = entry as string

      if (mapper !== null) {
        token = mapper(token)
      }
      if (!token.match(CIL_SYMBOL_REGEX)) {
        token = '"' + token + '"'
      }
      s += token
    }
    first = false
  }
  s += ')'
  return s
}
