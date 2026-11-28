import { Flags } from '@oclif/core'
import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import { fetchPhenotypeFlags, FlagValueFormatter, readPhenotypeFlagValues } from '../blobs/phenotype'
import { FlagType, GetExperimentsAndConfigsResponse } from '../proto-ts/vendor/adevtool/assets/heterodyne'
import { compareStrings } from '../util/data'

const DEFAULT_EXPERIMENT_SAMPLES = 5

/** Command options for sampling independent Phenotype experiment assignments. */
export const PHENOTYPE_EXPERIMENT_FLAGS = {
  'detect-experiments': Flags.boolean({
    description: 'repeat each device request without a cookie and report which flag values vary',
  }),
  samples: Flags.integer({
    dependsOn: ['detect-experiments'],
    min: 2,
    max: Number.MAX_SAFE_INTEGER,
    description: `number of requests per device for --detect-experiments (default: ${DEFAULT_EXPERIMENT_SAMPLES})`,
  }),
  outputDir: Flags.directory({
    dependsOn: ['detect-experiments'],
    description:
      'save the request and each sample (full pseudonymous cookie, flag values and raw response) in a new subdirectory per device',
  }),
}

/** The Phenotype package to sample and how its flags appear in reports and saved samples. */
interface ExperimentNamespace {
  packageName: string
  /** Defaults to the package name. DeviceConfig uses its shorter namespace name. */
  label?: string
  /** Flags selected for the device snapshot. Supplying this list groups the report by selection. */
  configuredFlags?: string[]
}

/** Sampling and reporting options for one device. */
interface ExperimentOptions {
  samples?: number
  /** Parent directory for the device's request and per-sample responses. */
  outputDir?: string
  /** Show this flag's value counts even when stable. Requires a single namespace. */
  flag?: string
}

type ValueCounts = Map<string, number>

const experimentValue: FlagValueFormatter = (value, type) => {
  // Preserve the type so a LONG and a STRING containing the same digits count separately.
  if (type === FlagType.STRING || type === FlagType.BYTES) return `${FlagType[type]} ${JSON.stringify(value)}`
  return `${FlagType[type]} ${Object.is(value, -0) ? '-0' : value}`
}

function readSample(response: GetExperimentsAndConfigsResponse, namespaces: ExperimentNamespace[]) {
  let sample = new Map<string, string>()
  for (let { packageName, label = packageName, configuredFlags } of namespaces) {
    // An ordinary Phenotype namespace can have no result for this device.
    if (configuredFlags === undefined && !response.packageResult.some(pkg => pkg.packageRef?.name === packageName)) {
      continue
    }
    for (let [name, value] of readPhenotypeFlagValues(response, packageName, experimentValue)) {
      sample.set(label + '/' + name, value)
    }
  }
  return sample
}

async function saveSample(
  dir: string,
  index: number,
  raw: Buffer,
  cookie: string | undefined,
  flags: Map<string, string>,
) {
  // Publish the pair together so an interrupted write cannot leave a partial sample for replay.
  let pending = await fs.mkdtemp(path.join(dir, '.sample-'))
  try {
    let sample = { pseudonymous_cookie: cookie ?? null, flags: Object.fromEntries(flags) }
    await fs.writeFile(path.join(pending, 'sample.json'), JSON.stringify(sample, null, 2) + '\n')
    await fs.writeFile(path.join(pending, 'response.pb'), raw)
    await fs.rename(pending, path.join(dir, `no_cookie_${index}`))
  } finally {
    await fs.rm(pending, { recursive: true, force: true })
  }
}

function displayValue(value: string) {
  if (value.length <= 100) return value
  let digest = createHash('sha256').update(value).digest('hex').slice(0, 12)
  return `${value.slice(0, 60)}… (sha256 ${digest})`
}

function valueDistribution(counts: ValueCounts, samples: number) {
  let missing = samples
  for (let count of counts.values()) missing -= count

  let variants = [...counts]
  if (missing > 0) variants.push(['<absent>', missing])
  return variants.sort(([a], [b]) => compareStrings(a, b))
}

function formatDistribution(variants: [string, number][]) {
  return variants.map(([value, count]) => `${displayValue(value)} ×${count}`).join(', ')
}

function experimentReport(
  codename: string,
  counts: Map<string, ValueCounts>,
  samples: number,
  namespaces: ExperimentNamespace[],
  flag?: string,
) {
  if (flag !== undefined) {
    let { packageName, label = packageName } = namespaces[0]
    let key = label + '/' + flag
    let variants = valueDistribution(counts.get(key) ?? new Map(), samples)
    return `${codename}: ${key} across ${samples} samples\n  ${formatDistribution(variants)}`
  }

  let selected = new Set<string>()
  for (let { packageName, label = packageName, configuredFlags } of namespaces) {
    for (let name of configuredFlags ?? []) selected.add(label + '/' + name)
  }

  let configured: string[] = []
  let unconfigured: string[] = []
  for (let [key, values] of [...counts].sort(([a], [b]) => compareStrings(a, b))) {
    let variants = valueDistribution(values, samples)
    if (variants.length === 1) continue
    let group = selected.has(key) ? configured : unconfigured
    group.push(`  ${key}: ${formatDistribution(variants)}`)
  }

  let varied = configured.length + unconfigured.length
  let total = `${codename}: ${varied} of ${counts.size} returned flags varied across ${samples} samples`
  if (varied === 0) return total
  if (namespaces.every(namespace => namespace.configuredFlags === undefined)) return [total, ...unconfigured].join('\n')
  return [
    total,
    [`Configured flags (${configured.length})`, ...configured].join('\n'),
    [`Unconfigured flags (${unconfigured.length})`, ...unconfigured].join('\n'),
  ].join('\n\n')
}

/**
 * Repeat the same cookie-free request for one device so Phenotype can assign each sample
 * independently. Report observed variations, grouping them when the caller supplies configured
 * flag names. When outputDir is set, save the request and each response with its issued cookie.
 */
export async function detectExperiments(
  codename: string,
  request: Buffer,
  namespaces: ExperimentNamespace[],
  { samples = DEFAULT_EXPERIMENT_SAMPLES, outputDir, flag }: ExperimentOptions,
) {
  let deviceDir: string | undefined
  if (outputDir !== undefined) {
    await fs.mkdir(outputDir, { recursive: true })
    deviceDir = path.join(outputDir, codename)
    // Each device directory belongs to one run, including when several runs start concurrently.
    await fs.mkdir(deviceDir)
    await fs.writeFile(path.join(deviceDir, 'request.pb'), request)
  }

  let counts = new Map<string, ValueCounts>()
  for (let i = 0; i < samples; i++) {
    // Reuse the identical request without sending back the cookie issued for any sample.
    let raw = await fetchPhenotypeFlags(request)
    let response = GetExperimentsAndConfigsResponse.decode(raw)
    let flags = readSample(response, namespaces)
    for (let [key, value] of flags) {
      let variants = counts.get(key) ?? new Map<string, number>()
      variants.set(value, (variants.get(value) ?? 0) + 1)
      counts.set(key, variants)
    }
    if (deviceDir !== undefined) await saveSample(deviceDir, i, raw, response.pseudonymousCookie, flags)
  }

  let report = experimentReport(codename, counts, samples, namespaces, flag)
  return deviceDir === undefined ? report : `${report}\n\nSamples saved in ${deviceDir}`
}
