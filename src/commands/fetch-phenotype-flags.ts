import { Command, Flags } from '@oclif/core'
import { promises as fs } from 'fs'
import { DEVICE_CONFIG_PACKAGE_PREFIX, getDeviceConfigRegistrations } from '../blobs/deviceconfig'
import {
  buildPhenotypeRequest,
  fetchPhenotypeFlags,
  getPhenotypeFlag,
  loadPhenotypeDevice,
  phenotypeTextproto,
} from '../blobs/phenotype'
import { extractPhenotypeRegistration } from '../blobs/phenotype-apk'
import { AppRegistration, Flag } from '../proto-ts/vendor/adevtool/assets/heterodyne'
import { useStderrForLogs } from '../util/log'

export default class FetchPhenotypeFlags extends Command {
  static description =
    'Fetch Phenotype flags using device metadata from a factory image. By default, register each namespace by name only. ' +
    'Requests default to English/US and omit Google account context, app parameters and runtime properties; ' +
    'flags may differ from those received by the installed app.'

  static flags = {
    device: Flags.string({ char: 'd', required: true, description: 'one Device config path or name' }),
    buildId: Flags.string({ char: 'b', description: 'factory image build ID (default: current device build)' }),
    apk: Flags.file({
      exists: true,
      description: 'app base APK providing registration metadata for each namespace',
    }),
    'device-config': Flags.boolean({
      exclusive: ['apk'],
      description: 'use the DeviceConfig registrations configured for this device and factory build',
    }),
    namespace: Flags.string({
      required: true,
      multiple: true,
      description: 'Phenotype name including any #Android-package suffix, or a DeviceConfig name with --device-config (repeatable)',
    }),
    flag: Flags.string({ description: 'output only this flag as a Flag textproto (requires one namespace)' }),
    language: Flags.string({ default: 'en', description: 'request language code, e.g. en or fr (not en-US)' }),
    country: Flags.string({ default: 'US', description: 'request country code, e.g. US or CH' }),
    output: Flags.string({ char: 'o', description: 'write response, flag or request preview textproto to this file' }),
    rawOut: Flags.string({ description: 'save the full raw response protobuf, regardless of --flag' }),
    dryRun: Flags.boolean({ default: false, description: 'print the generated request without contacting Phenotype' }),
  }

  async run() {
    let { flags } = await this.parse(FetchPhenotypeFlags)
    useStderrForLogs()
    if (flags.dryRun && flags.rawOut !== undefined) {
      throw new Error('--rawOut does not apply to --dryRun')
    }
    if (flags.namespace.length === 0 || flags.namespace.some(name => !name.trim())) {
      throw new Error('A Phenotype namespace is required')
    }
    let names = flags.namespace
    if (flags['device-config']) {
      names = names.map(name =>
        name.startsWith(DEVICE_CONFIG_PACKAGE_PREFIX) ? name.slice(DEVICE_CONFIG_PACKAGE_PREFIX.length) : name,
      )
    }
    let namespaces = [...new Set(names)]
    if (flags.flag !== undefined && namespaces.length !== 1) {
      throw new Error('--flag requires exactly one namespace')
    }
    let { device, imageDir, props } = await loadPhenotypeDevice(flags.device, flags.buildId)
    let apps: AppRegistration[]
    if (flags['device-config']) {
      apps = await getDeviceConfigRegistrations(device, imageDir, props, namespaces)
    } else {
      apps = []
      for (let name of namespaces) {
        let app =
          flags.apk === undefined
            ? AppRegistration.fromPartial({ configPackage: { name } })
            : await extractPhenotypeRegistration(flags.apk, name)
        apps.push(app)
      }
    }
    let request = buildPhenotypeRequest(props, device.device.name, apps, {
      language: flags.language,
      country: flags.country,
    })
    let textproto: Buffer
    if (flags.dryRun) {
      textproto = await phenotypeTextproto('decode', 'GetExperimentsAndConfigsRequest', request)
    } else {
      let response = await fetchPhenotypeFlags(request)
      if (flags.rawOut !== undefined) {
        await fs.writeFile(flags.rawOut, response)
      }
      if (flags.flag !== undefined) {
        let pkg = flags['device-config'] ? DEVICE_CONFIG_PACKAGE_PREFIX + namespaces[0] : namespaces[0]
        let flag = getPhenotypeFlag(response, pkg, flags.flag)
        textproto = await phenotypeTextproto('decode', 'Flag', Buffer.from(Flag.encode(flag).finish()))
      } else {
        textproto = await phenotypeTextproto('decode', 'GetExperimentsAndConfigsResponse', response)
      }
    }
    if (flags.output !== undefined) {
      await fs.writeFile(flags.output, textproto)
    } else {
      process.stdout.write(textproto)
    }
  }
}
