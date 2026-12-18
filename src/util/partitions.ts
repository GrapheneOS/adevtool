import assert from 'assert'
import { existsSync, promises as fs, readlinkSync } from 'fs'
import path from 'path'
import { PartPath } from '../blobs/file-list'
import { UNPACKED_APEXES_DIR_NAME } from '../frontend/source'
import { isFile } from './fs'

export enum Partition {
  Root = 'root',
  System = 'system',
  SystemDlkm = 'system_dlkm',
  SystemExt = 'system_ext',
  Product = 'product',
  Vendor = 'vendor',
  VendorDlkm = 'vendor_dlkm',
  Odm = 'odm',
  OdmDlkm = 'odm_dlkm',

  // Boot
  Boot = 'boot',
  Dt = 'dt',
  Dtbo = 'dtbo',
  InitBoot = 'init_boot',
  PvmFw = 'pvmfw',
  Ramdisk_16k = 'ramdisk_16k',
  Recovery = 'recovery',
  VendorRamdisk = 'vendor_ramdisk',
  VendorBoot = 'vendor_boot',
  VendorKernelBoot = 'vendor_kernel_boot',
}

export interface OverlayConfig {
  basePath: string
  dirOverlays: { [part: string]: string[] }
  fileOverlays: { [part: string]: Set<string> }
  fileOverlaysByDir: { [part: string]: { [dir: string]: Set<string> } }
}

export class PathResolver {
  overlay?: OverlayConfig
  private readonly recoveryRamdisk: string
  private overlayResolver?: PathResolver

  constructor(
    readonly basePath: string,
    readonly context: PathResolverContext = PathResolverContext.UNPACKED_IMAGE,
  ) {
    let recovery = path.join(basePath, 'vendor_boot/vendor-ramdisk-by-name/ramdisk_recovery')
    this.recoveryRamdisk =
      context === PathResolverContext.UNPACKED_IMAGE && existsSync(recovery)
        ? path.basename(readlinkSync(recovery)) + '__unpacked'
        : 'vendor_ramdisk00__unpacked'
  }

  resolve(part: Partition, relPath: string | null = null): string {
    let partPath = partitionRelativePath(part, this.context)
    if (part === Partition.Odm && existsSync(path.join(this.basePath, 'odm/etc/build.prop'))) partPath = 'odm'
    if (part === Partition.Recovery && this.context === PathResolverContext.UNPACKED_IMAGE) {
      partPath = path.join('vendor_boot', this.recoveryRamdisk)
    }

    if (
      part === Partition.VendorRamdisk &&
      (this.recoveryRamdisk !== 'vendor_ramdisk00__unpacked' ||
        this.context === PathResolverContext.BUILD_OUTPUT_DIR) &&
      (relPath === 'lib/modules' || relPath?.startsWith('lib/modules/'))
    ) {
      partPath =
        this.context === PathResolverContext.BUILD_OUTPUT_DIR
          ? 'vendor_ramdisk'
          : 'vendor_boot/vendor_ramdisk00__unpacked'
    }

    if (relPath !== null) {
      let overlay = this.overlay
      if (overlay !== undefined) {
        let partFileOverlays = overlay.fileOverlays[part]
        let shouldOverlay = false
        if (partFileOverlays !== undefined) {
          if (partFileOverlays.has(relPath)) {
            shouldOverlay = true
          }
        }
        if (!shouldOverlay) {
          let partDirOverlays = overlay.dirOverlays[part]
          if (partDirOverlays !== undefined) {
            for (let dirOverlay of partDirOverlays) {
              if (dirOverlay === relPath) {
                shouldOverlay = true
                break
              }
              if (
                relPath.length > dirOverlay.length &&
                relPath[dirOverlay.length] === '/' &&
                relPath.startsWith(dirOverlay)
              ) {
                shouldOverlay = true
                break
              }
            }
          }
        }
        if (shouldOverlay) {
          if (this.overlayResolver?.basePath !== overlay.basePath) {
            this.overlayResolver = new PathResolver(overlay.basePath, this.context)
          }
          return this.overlayResolver.resolve(part, relPath)
        }
      }
      return path.join(this.basePath, partPath, relPath)
    } else {
      return path.join(this.basePath, partPath)
    }
  }

  async *listRecursively(part: Partition, relPath: string | null): AsyncGenerator<PartPath> {
    // The platform fragment can contain both first-stage files and kernel modules.
    if (
      part === Partition.VendorRamdisk &&
      relPath === null &&
      !this.resolve(part, 'lib/modules').endsWith('/first_stage_ramdisk/lib/modules') &&
      existsSync(this.resolve(part, 'lib/modules'))
    ) {
      yield* this.listRecursively(part, 'lib/modules')
    }
    let dirPath = this.resolve(part, relPath)
    let overlaidFiles = new Set<string>()
    if (this.overlay !== undefined) {
      let dirs = this.overlay.fileOverlaysByDir[part]
      if (dirs !== undefined) {
        let files = dirs[relPath !== null ? relPath : '']
        if (files !== undefined) {
          overlaidFiles = new Set(files)
        }
      }
    }
    for (let entry of await fs.readdir(dirPath, { withFileTypes: true })) {
      let entryRelPath = relPath === null ? entry.name : path.join(relPath, entry.name)
      if (entry.isDirectory()) {
        if (isInnerPartitionPath(part, entryRelPath, this.context)) {
          continue
        }
        yield* this.listRecursively(part, entryRelPath)
      } else {
        overlaidFiles.delete(entry.name)
        yield new PartPath(part, entryRelPath)
      }
    }
    for (let fileName of overlaidFiles) {
      let fileRelPath = relPath !== null ? path.join(relPath, fileName) : fileName
      let filePath = this.resolve(part, fileRelPath)
      if (await isFile(filePath)) {
        yield new PartPath(part, fileRelPath)
      }
    }
  }

  backResolve(fullPath: string): PartPath | null {
    return backResolvePath(path.relative(this.basePath, fullPath), this.context, this.recoveryRamdisk)
  }

  getUnpackedApexDir() {
    assert(this.context === PathResolverContext.UNPACKED_IMAGE)
    return path.join(this.basePath, UNPACKED_APEXES_DIR_NAME)
  }

  resolveUnpackedApexPath(part: Partition, relPath: string) {
    assert(this.context === PathResolverContext.UNPACKED_IMAGE)
    let apexPath = this.resolve(part, relPath)
    return path.join(this.basePath, UNPACKED_APEXES_DIR_NAME, path.relative(this.basePath, apexPath))
  }
}

export enum PathResolverContext {
  UNPACKED_IMAGE,
  BUILD_OUTPUT_DIR,
}

export function partitionRelativePath(
  part: Partition,
  context: PathResolverContext = PathResolverContext.UNPACKED_IMAGE,
): string {
  switch (part) {
    case Partition.Root:
      return context === PathResolverContext.UNPACKED_IMAGE ? 'system' : 'root'
    case Partition.System:
      return context === PathResolverContext.UNPACKED_IMAGE ? 'system/system' : 'system'
    case Partition.Odm:
      return 'vendor/odm'
    case Partition.OdmDlkm:
      return 'vendor/odm_dlkm'
    case Partition.Recovery:
      return context === PathResolverContext.UNPACKED_IMAGE ? 'vendor_boot/vendor_ramdisk00__unpacked' : 'recovery/root'
    case Partition.InitBoot:
      return context === PathResolverContext.UNPACKED_IMAGE ? 'init_boot/ramdisk__unpacked' : 'ramdisk'
    case Partition.VendorRamdisk:
      return context === PathResolverContext.UNPACKED_IMAGE
        ? 'vendor_boot/vendor_ramdisk00__unpacked/first_stage_ramdisk'
        : 'vendor_ramdisk/first_stage_ramdisk'
    default:
      return part
  }
}

function backResolvePath(path: string, context: PathResolverContext, recoveryRamdisk: string): PartPath | null {
  let parts = path.split('/')
  let res = partitionFromPath(parts, context, recoveryRamdisk)
  if (res === null) {
    return null
  }
  return new PartPath(res[0], parts.slice(res[1]).join('/'))
}

function isInnerPartitionPath(part: Partition, relPath: string, context: PathResolverContext) {
  switch (part) {
    case Partition.Root:
      if (context === PathResolverContext.UNPACKED_IMAGE) {
        return relPath === Partition.System
      }
      break
    case Partition.Vendor:
      switch (relPath) {
        case 'odm':
        case 'odm_dlkm':
          return true
      }
      break
    case Partition.Recovery:
      if (context === PathResolverContext.UNPACKED_IMAGE && relPath === 'first_stage_ramdisk') {
        return true
      }
      break
  }
  return false
}

function partitionFromPath(
  parts: string[],
  context: PathResolverContext,
  recoveryRamdisk = 'vendor_ramdisk00__unpacked',
): [Partition, number] | null {
  assert(parts.length >= 1)
  let part1 = parts[0]
  let part2 = parts.length >= 2 ? parts[1] : null
  switch (part1) {
    case Partition.Root:
      if (context === PathResolverContext.BUILD_OUTPUT_DIR) {
        return [Partition.Root, 1]
      }
      break
    case Partition.System:
      if (context === PathResolverContext.BUILD_OUTPUT_DIR) {
        return [Partition.System, 1]
      }
      if (context === PathResolverContext.UNPACKED_IMAGE) {
        if (part2 === 'system') {
          return [Partition.System, 2]
        } else {
          return [Partition.Root, 1]
        }
      }
      break
    case Partition.Vendor:
      switch (part2) {
        case 'odm':
          return [Partition.Odm, 2]
        case 'odm_dlkm':
          return [Partition.OdmDlkm, 2]
      }
      return [Partition.Vendor, 1]
    case Partition.Recovery:
      if (context === PathResolverContext.BUILD_OUTPUT_DIR && part2 === 'root') {
        return [Partition.Recovery, 2]
      }
      break
    case Partition.VendorBoot:
      if (context === PathResolverContext.UNPACKED_IMAGE) {
        if (part2 === 'vendor_ramdisk00__unpacked' && parts[2] === 'first_stage_ramdisk') {
          return [Partition.VendorRamdisk, 3]
        }
        if (part2 === recoveryRamdisk) return [Partition.Recovery, 2]
        if (part2 === 'vendor_ramdisk00__unpacked' && parts[2] === 'lib' && parts[3] === 'modules') {
          return [Partition.VendorRamdisk, 2]
        }
      }
      break
    case Partition.SystemExt:
    case Partition.Odm:
    case Partition.Product:
    case Partition.SystemDlkm:
    case Partition.VendorDlkm:
    case Partition.VendorKernelBoot:
      return [part1, 1]
    case Partition.InitBoot:
      if (context === PathResolverContext.UNPACKED_IMAGE && part2 === 'ramdisk__unpacked') {
        return [Partition.InitBoot, 2]
      }
      if (context === PathResolverContext.BUILD_OUTPUT_DIR) {
        return [Partition.InitBoot, 1]
      }
      break
    case 'ramdisk':
      if (context === PathResolverContext.BUILD_OUTPUT_DIR) {
        return [Partition.InitBoot, 1]
      }
      break
    case 'vendor_ramdisk':
      if (context === PathResolverContext.BUILD_OUTPUT_DIR && part2 === 'lib' && parts[2] === 'modules') {
        return [Partition.VendorRamdisk, 1]
      }
      if (context === PathResolverContext.BUILD_OUTPUT_DIR && part2 === 'first_stage_ramdisk') {
        return [Partition.VendorRamdisk, 2]
      }
      break
  }
  return null
}

// Android system partitions, excluding "system"
export type ExtSysPartition = Partition.SystemExt | Partition.Product | Partition.Vendor | Partition.Odm
export const EXT_SYS_PARTITIONS = new Set([Partition.SystemExt, Partition.Product, Partition.Vendor, Partition.Odm])

// GKI DLKM partitions
export type DlkmPartition = Partition.SystemDlkm | Partition.VendorDlkm | Partition.OdmDlkm
export const DLKM_PARTITIONS = new Set([Partition.SystemDlkm, Partition.VendorDlkm, Partition.OdmDlkm])

export type ExtPartition = ExtSysPartition | DlkmPartition
export const EXT_PARTITIONS = new Set([
  ...EXT_SYS_PARTITIONS,
  ...DLKM_PARTITIONS,
  Partition.VendorRamdisk,
  Partition.InitBoot,
  Partition.Recovery,
])

// All system partitions
export type SysPartition = Partition.System | ExtPartition
export const ALL_SYS_PARTITIONS = new Set([Partition.System, ...EXT_PARTITIONS])

// All non-DLKM system partitions
export type RegularSysPartition = Partition.System | ExtSysPartition
export const REGULAR_SYS_PARTITIONS = new Set([Partition.System, ...EXT_SYS_PARTITIONS])

export const UNPACKABLE_BOOT_PARTITIONS = new Set<string>([
  Partition.Boot,
  Partition.InitBoot,
  Partition.VendorBoot,
  Partition.VendorKernelBoot,
])

export const NON_UNPACKABLE_BOOT_PARTITIONS = new Set<string>([Partition.Dt, Partition.Dtbo, Partition.PvmFw])

export const UNPACKABLE_PARTITION_IMAGES = new Set<string>([
  Partition.System,
  Partition.SystemDlkm,
  Partition.SystemExt,
  Partition.Product,
  Partition.Vendor,
  Partition.VendorDlkm,
  Partition.Odm,
  Partition.OdmDlkm,
  ...UNPACKABLE_BOOT_PARTITIONS,
])

export const STANDARD_PARTITION_IMAGES = new Set<string>([
  ...UNPACKABLE_PARTITION_IMAGES,
  ...NON_UNPACKABLE_BOOT_PARTITIONS,
])
