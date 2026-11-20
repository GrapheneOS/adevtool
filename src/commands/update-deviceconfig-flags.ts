import { Command, Flags } from '@oclif/core'
import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import { DEVICE_CONFIG_PACKAGE_PREFIX, getDeviceConfigRegistrations } from '../blobs/deviceconfig'
import { buildPhenotypeRequest, fetchPhenotypeFlags } from '../blobs/phenotype'
import { loadPartitionProps } from '../blobs/props'
import {
  DEVICE_CONFIGS_FLAG_WITH_BUILD_ID,
  DeviceConfig,
  getDeviceBuildId,
  loadDeviceConfigs,
  resolveBuildId,
} from '../config/device'
import { DEVICECONFIG_FLAGS_DIR } from '../config/paths'
import { forEachDevice } from '../frontend/devices'
import { deleteUnpackedDeviceImages, prepareFactoryImages } from '../frontend/source'
import { loadBuildIndex } from '../images/build-index'
import { Flag, FlagType, GetExperimentsAndConfigsResponse } from '../proto-ts/vendor/adevtool/assets/heterodyne'
import { mapGet } from '../util/data'
import { mkdirAndWriteFile } from '../util/fs'
import { PathResolver } from '../util/partitions'

// Returns the flag value as JSON text. JSON strings preserve arbitrary text and int64 precision.
// A finite DOUBLE is a JSON number with an exponent so Android's JSONTokener reads it as a Double
// and getString uses Double.toString.
function jsonValue(flag: Flag): string {
  switch (flag.type) {
    case FlagType.LONG:
      if (flag.longValue !== undefined) return JSON.stringify(flag.longValue)
      break
    case FlagType.BOOL:
      if (flag.boolValue !== undefined) return JSON.stringify(String(flag.boolValue))
      break
    case FlagType.STRING:
      if (flag.stringValue !== undefined) return JSON.stringify(flag.stringValue)
      break
    case FlagType.DOUBLE: {
      let value = flag.doubleValue
      if (value === undefined) break
      if (!Number.isFinite(value)) return JSON.stringify(String(value))
      return Object.is(value, -0) ? '-0.0' : value.toExponential()
    }
    case FlagType.BYTES:
      if (flag.bytesValue?.value !== undefined) {
        // Phenotype Flag uses standard Base64 with NO_WRAP | NO_PADDING.
        return JSON.stringify(Buffer.from(flag.bytesValue.value).toString('base64').replace(/=+$/, ''))
      }
      break
  }
  throw new Error(`Invalid DeviceConfig value for ${flag.name} (type ${flag.type})`)
}

/** Returns the contents of a snapshot file, a JSON object with the named flags of one config package. */
function buildSnapshot(response: GetExperimentsAndConfigsResponse, configPackageName: string, flagNames: string[]) {
  let packages = response.packageResult.filter(p => p.packageRef?.name === configPackageName)
  if (packages.length !== 1 || packages[0].namedFlagSet.length !== 0) {
    throw new Error(`${configPackageName}: expected one package with typed flag sets`)
  }

  let selection = new Set(flagNames)
  let values = new Map<string, string>()
  for (let flag of packages[0].flagSet.flatMap(set => set.flag)) {
    if (flag.name === undefined) throw new Error(`${configPackageName}: missing flag name`)
    if (!selection.has(flag.name)) continue
    let value = jsonValue(flag)
    // The server can return a flag in several flag sets. They have to agree.
    if (values.has(flag.name) && values.get(flag.name) !== value) {
      throw new Error(`${configPackageName}: conflicting values for ${flag.name}`)
    }
    values.set(flag.name, value)
  }

  // The values are JSON text already, so the object is assembled here. Sorted keys keep the file
  // stable between fetches.
  if (values.size === 0) return '{}\n'
  let rows = [...values.keys()].sort().map(key => `  ${JSON.stringify(key)}: ${values.get(key)}`)
  return '{\n' + rows.join(',\n') + '\n}\n'
}

function deviceSnapshotDir({ vendor, name }: DeviceConfig['device']) {
  for (let part of [vendor, name]) {
    if (!part || part === '.' || part === '..' || path.basename(part) !== part) {
      throw new Error(`Invalid DeviceConfig snapshot directory for ${vendor}/${name}`)
    }
  }
  return path.join(DEVICECONFIG_FLAGS_DIR, vendor, name)
}

/** Keep the previous snapshots available for recovery until the new directory is in place. */
async function replaceSnapshotDir(staged: string, output: string) {
  let previous = staged + '.old'
  await fs.mkdir(output, { recursive: true })
  await fs.rename(output, previous)
  try {
    await fs.rename(staged, output)
  } catch (error) {
    await fs.rename(previous, output)
    throw error
  }
  await fs.rm(previous, { recursive: true })
}

export default class UpdateDeviceconfigFlags extends Command {
  static description = 'Fetch the platform DeviceConfig namespaces selected in each device config.'
  static flags = {
    ...DEVICE_CONFIGS_FLAG_WITH_BUILD_ID,
    parallel: Flags.boolean({
      char: 'p',
      description: 'update devices in parallel',
      default: true,
      allowNo: true,
    }),
    devicesToKeepUnpacked: Flags.string({
      char: 'k',
      description:
        'Device or DeviceList config paths or names of unpacked images to keep. ' +
        'If set, remove unpacked images for other devices after their DeviceConfig flags are written.',
      multiple: true,
      default: [],
    }),
    debug: Flags.boolean({
      description: 'print the path of the APK or APEX whose version is sent for each namespace',
    }),
  }

  async run() {
    let { flags } = await this.parse(UpdateDeviceconfigFlags)
    let devices = await loadDeviceConfigs(flags.devices)
    let devicesToKeepUnpacked =
      flags.devicesToKeepUnpacked.length > 0
        ? new Set((await loadDeviceConfigs(flags.devicesToKeepUnpacked)).map(config => config.device.name))
        : undefined
    let index = await loadBuildIndex()
    let processDevice = async (device: DeviceConfig) => {
      let namespaces = Object.entries(device.deviceconfig)
      let codename = device.device.name
      let outputDir = deviceSnapshotDir(device.device)
      if (namespaces.length === 0) {
        await fs.rm(outputDir, { recursive: true, force: true })
        return
      }

      let buildId = resolveBuildId(flags.buildId ?? device.device.build_id, device)
      let images = await prepareFactoryImages(index, [device], [buildId])
      let imageDir = mapGet(images, getDeviceBuildId(device, buildId)).unpackedFactoryImageDir
      let props = await loadPartitionProps(new PathResolver(imageDir))

      // One request fetches every namespace of the device.
      let names = namespaces.map(([name]) => name)
      let registrations = await getDeviceConfigRegistrations(device, imageDir, props, names, flags.debug)
      let request = buildPhenotypeRequest(props, codename, registrations)
      await this.updateSnapshots(device, outputDir, request)

      if (devicesToKeepUnpacked && !devicesToKeepUnpacked.has(codename)) {
        await deleteUnpackedDeviceImages(images)
      }
    }
    await forEachDevice(devices, flags.parallel, processDevice, device => device.device.name)
  }

  private async updateSnapshots(config: DeviceConfig, outputDir: string, request: Buffer) {
    let response = GetExperimentsAndConfigsResponse.decode(await fetchPhenotypeFlags(request))
    let outputs: string[] = []
    let staged = outputDir + '.' + randomUUID()
    await fs.mkdir(staged, { recursive: true })
    try {
      for (let [namespace, entry] of Object.entries(config.deviceconfig)) {
        for (let [scope, flagNames] of Object.entries(entry.flags)) {
          let contents = buildSnapshot(response, DEVICE_CONFIG_PACKAGE_PREFIX + namespace, flagNames)
          let file = namespace + '.json'
          await mkdirAndWriteFile(path.join(staged, scope), file, contents)
          outputs.push(path.join(outputDir, scope, file))
        }
      }
      // Replacing the whole directory drops scopes and namespaces removed from the device config.
      await replaceSnapshotDir(staged, outputDir)
    } finally {
      await fs.rm(staged, { recursive: true, force: true })
    }
    for (let output of outputs) this.log(`${config.device.name}: updated ${output}`)
  }
}
