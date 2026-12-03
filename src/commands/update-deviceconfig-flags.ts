import { Command, Flags } from '@oclif/core'
import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import {
  DEVICE_CONFIG_PACKAGE_PREFIX,
  DEVICE_CONFIG_PSEUDONYMOUS_COOKIE,
  deviceConfigExperimentNamespaces,
  getDeviceConfigRegistrations,
} from '../blobs/deviceconfig'
import {
  buildPhenotypeRequest,
  fetchPhenotypeFlags,
  FlagValueFormatter,
  readPhenotypeFlagValues,
} from '../blobs/phenotype'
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
import { detectExperiments, PHENOTYPE_EXPERIMENT_FLAGS } from '../frontend/phenotype-experiments'
import { deleteUnpackedDeviceImages, prepareFactoryImages } from '../frontend/source'
import { loadBuildIndex } from '../images/build-index'
import { GetExperimentsAndConfigsResponse } from '../proto-ts/vendor/adevtool/assets/heterodyne'
import { mapGet } from '../util/data'
import { mkdirAndWriteFile } from '../util/fs'
import { PathResolver } from '../util/partitions'

const snapshotValue: FlagValueFormatter = value => {
  // An exponent distinguishes a DOUBLE from an integer when Android's JSONTokener reads it.
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Object.is(value, -0) ? '-0.0' : value.toExponential()
  }
  return JSON.stringify(String(value))
}

/** Returns a JSON snapshot if the response contains any of the selected flags. */
function buildSnapshot(response: GetExperimentsAndConfigsResponse, namespace: string, flagNames: string[]) {
  let values = readPhenotypeFlagValues(
    response,
    DEVICE_CONFIG_PACKAGE_PREFIX + namespace,
    snapshotValue,
    new Set(flagNames),
  )
  if (values.size === 0) return undefined
  // Assemble from JSON text to preserve the number representation. Sort keys for stable output.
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
  static description =
    'Fetch the platform DeviceConfig namespaces selected in each device config. ' +
    'Experiment detection skips snapshot updates and follows the usual factory image preparation and cleanup options.'
  static flags = {
    ...DEVICE_CONFIGS_FLAG_WITH_BUILD_ID,
    ...PHENOTYPE_EXPERIMENT_FLAGS,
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
        'If set, remove unpacked images for other devices after fetching their DeviceConfig flags.',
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
      let namespaces = Object.keys(device.deviceconfig)
      let codename = device.device.name
      let outputDir = deviceSnapshotDir(device.device)
      if (namespaces.length === 0) {
        if (!flags['detect-experiments']) await fs.rm(outputDir, { recursive: true, force: true })
        return
      }

      let buildId = resolveBuildId(flags.buildId ?? device.device.build_id, device)
      let images = await prepareFactoryImages(index, [device], [buildId])
      let imageDir = mapGet(images, getDeviceBuildId(device, buildId)).unpackedFactoryImageDir
      let props = await loadPartitionProps(new PathResolver(imageDir))

      // One request fetches every namespace of the device.
      let registrations = await getDeviceConfigRegistrations(device, imageDir, props, namespaces, flags.debug)
      let request = buildPhenotypeRequest(props, codename, registrations, {
        pseudonymousCookie: flags['detect-experiments'] ? undefined : DEVICE_CONFIG_PSEUDONYMOUS_COOKIE,
      })
      if (flags['detect-experiments']) {
        let packages = deviceConfigExperimentNamespaces(device, namespaces)
        this.log(await detectExperiments(codename, request, packages, flags))
      } else {
        await this.updateSnapshots(device, outputDir, request)
      }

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
          let contents = buildSnapshot(response, namespace, flagNames)
          if (contents === undefined) continue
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
