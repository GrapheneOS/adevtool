import fetch from 'node-fetch'
import path from 'path'
import { getDeviceBuildId, loadDeviceConfigs, resolveBuildId } from '../config/device'
import { ADEVTOOL_DIR, getHostBinPath } from '../config/paths'
import { prepareFactoryImages } from '../frontend/source'
import { loadBuildIndex } from '../images/build-index'
import {
  AppRegistration,
  ClientInfo_ClientType,
  ConfigPackageRef,
  FetchReason,
  Flag,
  FlagType,
  GetExperimentsAndConfigsRequest,
  GetExperimentsAndConfigsResponse,
} from '../proto-ts/vendor/adevtool/assets/heterodyne'
import { PathResolver } from '../util/partitions'
import { spawnAsync2 } from '../util/process'
import {
  BOOT_HARDWARE_PROP,
  BUILD_ID_PROP,
  BUILD_VERSION_SDK_PROP,
  deriveBuildFingerprint,
  getProp,
  HARDWARE_PROP,
  loadPartitionProps,
  PartitionProps,
  synthRoProduct,
} from './props'

const PROTO_PATH = path.join(ADEVTOOL_DIR, 'assets', 'heterodyne.proto')
const FETCH_REASON = FetchReason.NEW_APPLICATION
const CLIENT_TYPE = 1 // GMSCORE_PHENOTYPE, separate from ClientInfo.ClientType.
const URL = 'https://www.googleapis.com/experimentsandconfigs/v1/getExperimentsAndConfigs'
const GMS_VERSION_CODE = 263436035
const CRONET_VERSION = '151.0.7922.83'

interface PhenotypeRequestOptions {
  language?: string
  country?: string
  pseudonymousCookie?: string
}

export async function phenotypeTextproto(
  mode: 'encode' | 'decode',
  message: 'AppRegistration' | 'Flag' | 'GetExperimentsAndConfigsRequest' | 'GetExperimentsAndConfigsResponse',
  input: Buffer,
) {
  return spawnAsync2({
    command: await getHostBinPath('aprotoc'),
    args: [`--proto_path=${path.dirname(PROTO_PATH)}`, `--${mode}=heterodyne.${message}`, PROTO_PATH],
    stdinData: input,
  })
}

export async function parsePhenotypeApp(textproto: Buffer, configPackageName?: string): Promise<AppRegistration> {
  let binary = await phenotypeTextproto('encode', 'AppRegistration', textproto)
  let app = AppRegistration.decode(binary)
  if (configPackageName !== undefined) {
    app.configPackage ??= ConfigPackageRef.fromPartial({})
    app.configPackage.name = configPackageName
  }
  if (!app.configPackage?.name?.trim()) {
    throw new Error('AppRegistration textproto requires config_package.name')
  }
  return app
}

export function buildPhenotypeClientProperties(
  props: PartitionProps,
  codename: string,
  options: PhenotypeRequestOptions = {},
) {
  let sdkVersion = Number(getProp(props, BUILD_VERSION_SDK_PROP))
  let fingerprint = deriveBuildFingerprint(props)
  let buildId = getProp(props, BUILD_ID_PROP)
  if (!Number.isSafeInteger(sdkVersion) || sdkVersion <= 0 || !fingerprint || !buildId) {
    throw new Error(`${codename}: missing or invalid SDK version, build ID or fingerprint in factory image`)
  }
  return {
    pseudonymousCookie: options.pseudonymousCookie,
    clientInfo: {
      clientType: ClientInfo_ClientType.ANDROID,
      androidClientInfo: {
        sdkVersion,
        model: synthRoProduct(props, 'model'),
        product: synthRoProduct(props, 'name') ?? codename,
        osBuild: buildId,
        hardware: getProp(props, HARDWARE_PROP) ?? getProp(props, BOOT_HARDWARE_PROP) ?? codename,
        device: synthRoProduct(props, 'device') ?? codename,
        locale: options.language ?? 'en',
        country: options.country ?? 'US',
        manufacturer: synthRoProduct(props, 'manufacturer'),
        brand: synthRoProduct(props, 'brand'),
        board: getProp(props, 'ro.product.board'),
        fingerprint,
        // Without a client version, Phenotype can omit flags, e.g. some DeviceConfig flags.
        gmsVersionCode: GMS_VERSION_CODE,
      },
    },
  }
}

export function buildPhenotypeRequest(
  props: PartitionProps,
  codename: string,
  registrations: AppRegistration | AppRegistration[],
  options: PhenotypeRequestOptions = {},
) {
  let apps = Array.isArray(registrations) ? registrations : [registrations]
  if (apps.length === 0) throw new Error('At least one Phenotype registration is required')
  let variant = apps[0].configPackage?.variant
  let request = GetExperimentsAndConfigsRequest.fromPartial({
    clientProperties: buildPhenotypeClientProperties(props, codename, options),
    app: apps,
    fetchReason: FETCH_REASON,
    clientType: CLIENT_TYPE,
    triggeringPackage: apps.every(app => app.configPackage?.variant === variant) ? variant : undefined,
  })
  return Buffer.from(GetExperimentsAndConfigsRequest.encode(request).finish())
}

export async function loadPhenotypeDevice(deviceName: string, build: string | undefined) {
  let devices = await loadDeviceConfigs([deviceName])
  if (devices.length !== 1) {
    throw new Error('-d must select exactly one device')
  }
  let device = devices[0]
  let buildId = resolveBuildId(build ?? device.device.build_id, device)
  let images = await prepareFactoryImages(await loadBuildIndex(), [device], [buildId])
  let image = images.get(getDeviceBuildId(device, buildId))
  if (image === undefined) {
    throw new Error(`${device.device.name}: factory image for ${buildId} was not prepared`)
  }
  let props = await loadPartitionProps(new PathResolver(image.unpackedFactoryImageDir))
  return { device, imageDir: image.unpackedFactoryImageDir, props }
}

export async function preparePhenotypeRequest(
  deviceName: string,
  build: string | undefined,
  registrations: AppRegistration | AppRegistration[],
  options: PhenotypeRequestOptions = {},
) {
  let { device, props } = await loadPhenotypeDevice(deviceName, build)
  return { device, request: buildPhenotypeRequest(props, device.device.name, registrations, options) }
}

export async function fetchPhenotypeFlags(request: Buffer): Promise<Buffer> {
  let build = GetExperimentsAndConfigsRequest.decode(request).clientProperties?.clientInfo?.androidClientInfo
  let release = build?.fingerprint?.match(/^[^/]+\/[^/]+\/[^:]+:([^/]+)\//)?.[1] ?? ''
  let locale = [build?.locale, build?.country].filter(Boolean).join('_')
  let userAgent = `com.google.android.gms/${GMS_VERSION_CODE} (Linux; U; Android ${release}; ${locale}`
  if (build?.model) {
    userAgent += `; ${build.model}`
  }
  if (build?.osBuild) {
    userAgent += `; Build/${build.osBuild}`
  }
  userAgent += `; Cronet/${CRONET_VERSION})`
  let response = await fetch(`${URL}?r=${FETCH_REASON}&c=${CLIENT_TYPE}`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
    headers: {
      'Content-Type': 'application/x-protobuf',
      'User-Agent': userAgent,
    },
    body: request,
  })
  let body = Buffer.from(await response.arrayBuffer())
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from Phenotype: ${response.statusText}\n${body.subarray(0, 512)}`)
  }
  return body
}

export function getPhenotypeFlag(response: Buffer, packageName: string, flagName: string): Flag {
  let decoded = GetExperimentsAndConfigsResponse.decode(response)
  let matches = decoded.packageResult
    .filter(pkg => pkg.packageRef?.name === packageName)
    .flatMap(pkg => pkg.flagSet)
    .flatMap(set => set.flag)
    .filter(flag => flag.name === flagName)
  if (matches.length !== 1) {
    throw new Error(`${packageName}: expected one value for flag ${flagName}, received ${matches.length}`)
  }
  return matches[0]
}

export function getPhenotypeBytesFlag(response: Buffer, packageName: string, flagName: string): Buffer {
  let flag = getPhenotypeFlag(response, packageName, flagName)
  if (flag.type !== FlagType.BYTES || flag.bytesValue?.value === undefined) {
    throw new Error(`${packageName}: flag ${flagName} is not a bytes value`)
  }
  return Buffer.from(flag.bytesValue.value)
}

export type FlagValueFormatter = (value: string | boolean | number, type: FlagType) => string

function formatFlagValue(flag: Flag, format: FlagValueFormatter): string {
  switch (flag.type) {
    case FlagType.LONG:
      if (flag.longValue !== undefined) return format(flag.longValue, flag.type)
      break
    case FlagType.BOOL:
      if (flag.boolValue !== undefined) return format(flag.boolValue, flag.type)
      break
    case FlagType.STRING:
      if (flag.stringValue !== undefined) return format(flag.stringValue, flag.type)
      break
    case FlagType.DOUBLE:
      if (flag.doubleValue !== undefined) return format(flag.doubleValue, flag.type)
      break
    case FlagType.BYTES:
      if (flag.bytesValue?.value !== undefined) {
        // Play services uses standard Base64 without padding for DeviceConfig byte values.
        return format(Buffer.from(flag.bytesValue.value).toString('base64').replace(/=+$/, ''), flag.type)
      }
  }
  throw new Error(`Invalid Phenotype value for ${flag.name} (type ${flag.type})`)
}

/**
 * Read the typed values of one Phenotype package. The optional selection limits which flags
 * are formatted. A flag appearing in several flag sets must have the same formatted value in each.
 */
export function readPhenotypeFlagValues(
  response: GetExperimentsAndConfigsResponse,
  configPackageName: string,
  format: FlagValueFormatter,
  selection?: Set<string>,
) {
  let packages = response.packageResult.filter(p => p.packageRef?.name === configPackageName)
  if (packages.length !== 1 || packages[0].namedFlagSet.length !== 0) {
    throw new Error(`${configPackageName}: expected one package with typed flag sets`)
  }

  let values = new Map<string, string>()
  for (let flag of packages[0].flagSet.flatMap(set => set.flag)) {
    if (flag.name === undefined) throw new Error(`${configPackageName}: missing flag name`)
    if (selection && !selection.has(flag.name)) continue
    let value = formatFlagValue(flag, format)
    // The server can return a flag in several flag sets. They have to agree.
    if (values.has(flag.name) && values.get(flag.name) !== value) {
      throw new Error(`${configPackageName}: conflicting values for ${flag.name}`)
    }
    values.set(flag.name, value)
  }
  return values
}
