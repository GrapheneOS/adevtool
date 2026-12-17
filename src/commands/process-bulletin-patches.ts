import { confirm } from '@inquirer/prompts'
import { Command, Flags } from '@oclif/core'
import assert from 'assert'
import chalk from 'chalk'
import { promises as fs } from 'fs'
import { tmpdir } from 'node:os'
import path from 'path'
import util from 'util'
import xml2js from 'xml2js'
import YAML from 'yaml'
import { OS_CHECKOUT_DIR } from '../config/paths'
import { assertDefined, compareStrings, mapGet, updateMultiMap, updateMultiSet } from '../util/data'
import { isDirectory, isFile, listFilesRecursive, readFile, removeEmptyDirsRecursive } from '../util/fs'
import { assertIsFullCommitHash, spawnGit, spawnGitNoOut } from '../util/git'
import { log } from '../util/log'
import { spawnAsync2, spawnAsyncNoOut, spawnAsyncStdin, spawnAsyncUnchecked } from '../util/process'
import { ManifestConfig } from './generate-manifest'

export class ProcessBulletinPatches extends Command {
  static flags = {
    bulletinSource: Flags.file({ char: 'f', required: true, multiple: true }),
    osManifestConfig: Flags.file({ default: path.join(OS_CHECKOUT_DIR, '.repo/manifests/config.yml') }),
    osManifestFile: Flags.file({ default: path.join(OS_CHECKOUT_DIR, '.repo/manifests/default.xml') }),
    ignoreCommits: Flags.string({ multiple: true, default: [] }),
    keepTempDir: Flags.boolean(),
    commitTitle: Flags.string(),
    outDir: Flags.file({ required: true }),
  }

  async run() {
    let { flags } = await this.parse(ProcessBulletinPatches)
    {
      let outStatus = await spawnGit(flags.outDir, ['status', '--short'])
      if (outStatus !== '') {
        log(`${flags.outDir} is not clean:\n` + outStatus)
        return
      }
    }

    let [additionalPatchesDir, prerequisitePatchesDir, replacementPatchesDir, skippedPatchesDir] = await Promise.all([
      readPatchesDir(path.join(flags.outDir, 'additional-patches'), PatchType.Additional),
      readPatchesDir(path.join(flags.outDir, 'prerequisite-patches'), PatchType.Prerequisite),
      readPatchesDir(path.join(flags.outDir, 'replacement-patches'), PatchType.Replacement),
      readPatchesDir(path.join(flags.outDir, 'patches-to-skip'), PatchType.Skipped),
    ])

    for (let [dir, replacementPatches] of replacementPatchesDir.patchMap) {
      let skippedPatches = new Map<string, Patch>()
      for (let patch of skippedPatchesDir.patchMap.get(dir) ?? []) {
        skippedPatches.set(path.basename(patch.srcFilePath), patch)
      }
      for (let patch of replacementPatches) {
        let skippedPatch = skippedPatches.get(path.basename(patch.srcFilePath))
        if (skippedPatch === undefined) {
          throw new Error(`${patch.srcFilePath} has no corresponding patch in patches-to-skip`)
        }
        skippedPatch.replacementPatch = patch
      }
    }

    let ignoreCommits = new Set<string>()
    for (let e of flags.ignoreCommits) {
      assertIsFullCommitHash(e)
      assert(!ignoreCommits.has(e), e)
      ignoreCommits.add(e)
    }
    let unusedIgnoreCommits = new Set(ignoreCommits)

    let projectNamePathMap = new Map<string, string>()
    // reverse mapping
    let repoPathProjectNameMap = new Map<string, string>()
    {
      let manifest = await xml2js.parseStringPromise(await readFile(flags.osManifestFile))
      let projects = manifest.manifest.project as XmlElement[]
      for (let proj of projects) {
        let aospName = proj.$['aosp-name']
        if (aospName === undefined) {
          aospName = assertDefined(proj.$.name)
        }
        let path = proj.$.path
        projectNamePathMap.set(aospName, path)
        repoPathProjectNameMap.set(path, aospName)
      }
    }

    let manifestConfig = YAML.parse(await readFile(flags.osManifestConfig)) as ManifestConfig
    let securityBulletinRevision = manifestConfig.security_bulletin_revision
    assert(securityBulletinRevision.startsWith('android-'))
    assert(securityBulletinRevision.includes('.0.0_r'))
    let baseAndroidVersion = securityBulletinRevision.substring(
      'android-'.length,
      securityBulletinRevision.lastIndexOf('_'),
    )

    let fullRepoPatchesMap = new Map<string, Patch[]>()

    let bulletinDirs: BulletinDir[] = []

    let tmpDir = await fs.mkdtemp(path.join(tmpdir(), 'bulletin-patches-'))

    let finalYearMonths = new Set<string>()

    // collect patches and CVE info from all provided bulletin dirs
    for (let bulletinSrc of flags.bulletinSource) {
      log(`===========================\nchecking ${bulletinSrc}`)

      let srcStat = await fs.stat(bulletinSrc)
      if (!srcStat.isFile()) {
        throw new Error('unknown source ' + util.inspect(srcStat))
      }

      let partSuffix = '.part1'
      if (bulletinSrc.endsWith(partSuffix)) {
        let partsDir = path.dirname(bulletinSrc)
        let dirEntries = await fs.readdir(partsDir, { withFileTypes: true })
        let srcFileName = path.basename(bulletinSrc)
        let base = srcFileName.slice(0, -1)
        let parts = dirEntries.filter(de => de.isFile() && de.name.startsWith(base)).map(de => de.name)
        parts.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        let out = path.join(tmpDir, srcFileName.slice(0, -partSuffix.length))
        log('combining ' + parts + ' into ' + out)
        for (let part of parts) {
          await fs.appendFile(out, await fs.readFile(path.join(partsDir, part)))
        }
        bulletinSrc = out
      }

      let unpackedSrc = path.join(tmpDir, path.basename(bulletinSrc) + '-dir')
      await fs.mkdir(unpackedSrc)

      let type: BulletinType

      if (bulletinSrc.endsWith('.zip')) {
        type = BulletinType.FinalSigned
        let res = await spawnAsync2({
          command: '/bin/unzip',
          args: ['-q', bulletinSrc],
          spawnOpts: { cwd: unpackedSrc },
        })
        assert(res.length === 0)
      } else if (bulletinSrc.includes('.tar.')) {
        type = BulletinType.Beta
        // use OS variants of tar and xzcat since AOSP prebuilts are much slower as of Android 17
        let res = await spawnAsync2({
          command: '/bin/tar',
          args: ['--extract', '--use-compress-program=/bin/xzcat', `--file=${bulletinSrc}`],
          spawnOpts: { cwd: unpackedSrc, stdio: 'inherit' },
        })
        assert(res.length === 0)
      } else {
        throw new Error('unknown source ' + bulletinSrc)
      }

      if (type === BulletinType.Beta) {
        let psbDir = path.join(unpackedSrc, 'Partner Security Bulletin')
        assert(await isDirectory(psbDir), psbDir)
        let bpbDir = path.join(psbDir, 'Beta Partner Bulletins')
        assert(await isDirectory(bpbDir), bpbDir)

        for (let year of (await fs.readdir(bpbDir)).sort()) {
          let yearDir = path.join(bpbDir, year)
          yearMonthLoop: for (let yearMonth of (await fs.readdir(yearDir)).sort()) {
            if (finalYearMonths.has(yearMonth)) {
              log('skipping finalized ' + yearMonth + ' from preview bulletin ' + unpackedSrc)
              continue
            }
            let versionsDir = path.join(yearDir, yearMonth, 'ANDROID')
            assert(await isDirectory(versionsDir), versionsDir)
            let versions = (await fs.readdir(versionsDir)).sort((a, b) =>
              a.localeCompare(b, undefined, { numeric: true }),
            )
            assert(versions.length > 0, versionsDir)
            for (let version of versions) {
              if (version.match('^v[0-9]+$') === null) {
                throw new Error('invalid versions dir ' + versionsDir + ' ; ' + versions)
              }
            }
            let latestVersionDir: string
            let patchesIndexSuffix = '-patches-index.json'
            let indices: string[]
            for (;;) {
              let versionDirName = assertDefined(versions.pop())
              latestVersionDir = path.join(versionsDir, versionDirName)
              let relVersionDirPath = path.relative(bpbDir, latestVersionDir)
              indices = (await fs.readdir(latestVersionDir))
                .filter(e => e.endsWith(patchesIndexSuffix))
                .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
              if (indices.length === 0) {
                log(relVersionDirPath + ' does not include a patch-index file')
                if (versions.length === 0) {
                  log('all versions lack a patch-index file in versions dir ' + versionsDir)
                  continue yearMonthLoop
                }
                continue
              }
              log('found ' + indices[indices.length - 1] + ' in ' + relVersionDirPath)
              break
            }

            let indexName = indices[indices.length - 1]
            let baseName = indexName.slice(0, -patchesIndexSuffix.length)
            let bulletinJsonPath = path.join(latestVersionDir, baseName + '.json')
            assert(await isFile(bulletinJsonPath), bulletinJsonPath)
            let subVersionIndex = baseName.lastIndexOf('_v')
            let subVersion = ''
            if (subVersionIndex > 0) {
              subVersion = baseName.substring(subVersionIndex)
            }
            let patchesDirPath = path.join(latestVersionDir, 'patches' + subVersion)
            assert(await isDirectory(patchesDirPath), patchesDirPath)

            let patchIndexJsonPath = path.join(latestVersionDir, indexName)
            assert(await isFile(patchIndexJsonPath), patchIndexJsonPath)

            bulletinDirs.push({
              type: BulletinType.Beta,
              baseDir: latestVersionDir,
              yearMonth,
              bulletinJsonPath,
              patchIndexJsonPath,
              patchesDirPath,
            })
          }
        }
      } else if (type === BulletinType.FinalSigned) {
        let dirs = await fs.readdir(unpackedSrc)
        assert(dirs.length === 1)
        let yearMonth = dirs[0]
        assert(!finalYearMonths.has(yearMonth), unpackedSrc)
        finalYearMonths.add(yearMonth)
        let basePath = path.join(unpackedSrc, yearMonth)
        let patchIndices = (await fs.readdir(basePath)).filter(e => e.endsWith('-patches-index.json'))
        assert(patchIndices.length === 1, util.inspect(patchIndices))
        let patchIndexJsonName = patchIndices[0]
        let namePrefixLength = (yearMonth + '-android-bulletin-partner-preview').length
        let nameSuffixLength = '-patches-index.json'.length
        assert(namePrefixLength + nameSuffixLength <= patchIndexJsonName.length, patchIndexJsonName)
        let nameInfix = patchIndexJsonName.substring(namePrefixLength, patchIndexJsonName.length - nameSuffixLength)
        let patchIndexJsonPath = path.join(basePath, patchIndexJsonName)
        assert(await isFile(patchIndexJsonPath), patchIndexJsonPath)

        let bulletinJsonPath = path.join(
          basePath,
          yearMonth + '-android-bulletin-partner-preview' + nameInfix + '.json',
        )
        assert(await isFile(bulletinJsonPath), bulletinJsonPath)
        let patchesZip = path.join(
          basePath,
          yearMonth + '-android-bulletin-partner-preview' + nameInfix + '-patches.zip',
        )
        assert(await isFile(patchesZip), patchesZip)
        {
          let patchesZipSig = patchesZip + '.asc'
          assert(await isFile(patchesZipSig), patchesZipSig)
          let gpgRes = await spawnAsyncUnchecked({
            command: 'gpg',
            args: ['--status-fd', '1', '--batch', '--no-tty', '--verify', patchesZipSig, patchesZip],
          })
          let gpgStatus = gpgRes.stdout.toString()
          let gpgErrMsg = () => {
            let head = `Signature verification failed for ${path.basename(patchesZip)} inside ${bulletinSrc}.`
            let gpgOut = `GPG status:
${gpgStatus}
GPG log:
${gpgRes.stderr.toString()}`
            if (gpgStatus.includes('[GNUPG:] NO_PUBKEY')) {
              return `${head}

Check whether Google's public keys are imported into local GPG keyring. Google's public key can be fetched from https://services.google.com/corporate/publickey.txt

${gpgOut}`
            } else {
              return head + '\n' + gpgOut
            }
          }
          if (gpgRes.exitCode !== 0) {
            throw new Error(gpgErrMsg())
          }
          let gpgLines = gpgStatus.split('\n')
          if (
            !gpgLines.includes('[GNUPG:] GOODSIG 7A05683927600322 Android Security (Bulletins) <security@android.com>')
          ) {
            throw new Error(gpgErrMsg())
          }
          let validSigLine = gpgLines.find(l =>
            l.startsWith('[GNUPG:] VALIDSIG 4E93FA977B2160FDE4330AAC7A05683927600322 '),
          )
          if (validSigLine === undefined || !validSigLine.endsWith(' 4E93FA977B2160FDE4330AAC7A05683927600322')) {
            throw new Error(gpgErrMsg())
          }
          log(`${path.basename(patchesZip)}: ${validSigLine}`)
        }
        let res = await spawnAsync2({
          command: '/bin/unzip',
          args: ['-q', patchesZip],
          spawnOpts: { cwd: basePath },
        })
        assert(res.length === 0)
        let patchesDirPath = path.join(
          basePath,
          yearMonth + '-android-bulletin-partner-preview' + nameInfix + '-patches/patches',
          manifestConfig.security_bulletin_revision,
        )
        assert(await isDirectory(patchesDirPath), patchesDirPath)
        bulletinDirs.push({
          type: BulletinType.FinalSigned,
          baseDir: basePath,
          yearMonth,
          bulletinJsonPath,
          patchIndexJsonPath,
          patchesDirPath,
        })
      }
    }

    let yearMonthOrigPatches = new Map<string, string[]>()

    // repo path -> patch paths
    let usedSkipEntries = new Map<string, string[]>()
    // repo path -> patch contents -> patch file path
    let seenOriginalPatches = new Map<string, Map<string, string>>()

    // collect patches and CVE info from all provided bulletin sources
    for (let bulletinDir of bulletinDirs) {
      log(`===========================\nprocessing ${bulletinDir.yearMonth}: '${bulletinDir.baseDir}'`)

      let patchesIndex = JSON.parse(await readFile(bulletinDir.patchIndexJsonPath)) as SecurityBulletinPatchesIndex
      if (patchesIndex.patches === undefined) {
        log('no patches for any Android version')
        continue
      }
      let patches = patchesIndex.patches[securityBulletinRevision]
      if (patches === undefined) {
        log('no patches for ' + securityBulletinRevision)
        continue
      }
      let repoShasMap = new Map<string, string[]>()
      let repoShasSetMap = new Map<string, Set<string>>()
      for (let repoPatches of patches.projects) {
        let repo = assertDefined(repoPatches.repo)
        assert(!repoShasSetMap.has(repo))
        repoShasSetMap.set(repo, new Set(assertDefined(repoPatches.shas)))
        assert(!repoShasMap.has(repo))
        repoShasMap.set(repo, repoPatches.shas)
      }

      let bulletin = JSON.parse(await readFile(bulletinDir.bulletinJsonPath)) as BulletinInfo

      let cveInfoMap = new Map<string, Set<string>>() // patch SHA -> patch CVE infos

      for (let vuln of bulletin.vulnerabilities) {
        let cves = vuln.CVE
        if (cves === undefined || vuln.version_data === undefined) {
          continue
        }
        let versionData = vuln.version_data[baseAndroidVersion]
        if (versionData === undefined) {
          continue
        }
        let branches = versionData.branches
        assert(branches.length === 1)
        for (let cve of cves.split(',')) {
          let severity = assertDefined(versionData.severity, cve)
          let type = assertDefined(versionData.type, cve)
          let cveInfo = [cve, CVE_INFO_SEVERITY_PREFIX + severity, CVE_INFO_TYPE_PREFIX + type].join(
            CVE_INFO_ITEM_SEPARATOR,
          )
          for (let data of branches[0].projects) {
            let repo = assertDefined(data.repo)
            let presentShas = assertDefined(repoShasSetMap.get(repo))
            for (let sha of assertDefined(data.shas)) {
              assert(presentShas.has(sha), sha)
              updateMultiSet(cveInfoMap, sha, cveInfo)
            }
          }
        }
      }

      let shaPatchMap: Map<string, string> | null = null // commit hash -> patch path
      if (bulletinDir.type === BulletinType.FinalSigned) {
        shaPatchMap = await readPatchesFromFinalBulletinDir(bulletinDir)
      }

      for (let [repo, shas] of repoShasMap.entries()) {
        let repoPath = projectNamePathMap.get(repo)
        if (repoPath === undefined) {
          log('WARNING: skipping missing repo ' + repo)
          continue
        }
        let repoPatches: Patch[] = []
        let repoPatchesToSkip = new Map<string, Patch>()
        for (let patch of skippedPatchesDir.patchMap.get(repoPath) ?? []) {
          let prev = repoPatchesToSkip.get(patch.patchContents)
          if (prev !== undefined) {
            throw new Error(`${patch.srcFilePath} and ${prev.srcFilePath} have the same contents`)
          }
          repoPatchesToSkip.set(patch.patchContents, patch)
        }
        let seenOriginalRepoPatches = seenOriginalPatches.get(repoPath)
        if (seenOriginalRepoPatches === undefined) {
          seenOriginalRepoPatches = new Map()
          seenOriginalPatches.set(repoPath, seenOriginalRepoPatches)
        }
        for (let sha of shas) {
          if (ignoreCommits.has(sha)) {
            unusedIgnoreCommits.delete(sha)
            log(`skipping ${sha} since it's specified by --ignoreCommits`)
            continue
          }
          let filePath: string
          switch (bulletinDir.type) {
            case BulletinType.Beta:
              filePath = path.join(bulletinDir.patchesDirPath, sha + '.patch')
              updateMultiMap(yearMonthOrigPatches, bulletinDir.yearMonth, filePath)
              break
            case BulletinType.FinalSigned:
              assert(shaPatchMap !== null)
              filePath = mapGet(shaPatchMap, sha)
              break
          }
          let patch: string = await readFile(filePath)
          let skippedPatch = repoPatchesToSkip.get(patch)
          let replacement: Patch | undefined
          if (skippedPatch !== undefined) {
            updateMultiMap(usedSkipEntries, repoPath, skippedPatch.srcFilePath)
            replacement = skippedPatch.replacementPatch
            if (replacement === undefined) {
              log(
                `skipping ${path.relative(bulletinDir.patchesDirPath, filePath)} since ` +
                  `it's part of patches-to-skip: ${path.relative(skippedPatchesDir.dirPath, skippedPatch.srcFilePath)}`,
              )
              continue
            }
            log(
              `replacing ${path.relative(bulletinDir.patchesDirPath, filePath)} with ` +
                `a replacement patch: ${path.relative(replacementPatchesDir.dirPath, replacement.srcFilePath)}`,
            )
            patch = replacement.patchContents
          }
          let prevPath = seenOriginalRepoPatches.get(patch)
          if (prevPath === undefined) {
            seenOriginalRepoPatches.set(patch, filePath)
          } else {
            log(
              `skipping ${path.relative(bulletinDir.patchesDirPath, filePath)} since it's exactly the same as ${path.relative(bulletinDir.patchesDirPath, prevPath)}`,
            )
            continue
          }

          let patchMessageStartMarker = '\n\n'
          let patchMessageStart = patch.indexOf(patchMessageStartMarker)
          assert(patchMessageStart > 0)
          let patchHeader = patch.substring(0, patchMessageStart)
          let cveInfoSet = cveInfoMap.get(sha)
          let patchContents: string
          if (cveInfoSet !== undefined) {
            let cveInfoStr =
              '\n' +
              Array.from(cveInfoSet)
                .sort()
                .map(s => CVE_INFO_HEADER + s)
                .join('')
            patchContents = patchHeader + cveInfoStr + patch.substring(patchMessageStart)
          } else {
            patchContents = patch
          }
          repoPatches.push({
            patchContents: patchContents,
            srcFilePath: filePath,
            type: PatchType.Regular,
            replacementPatch: replacement,
          })
        }
        if (repoPatches.length === 0) {
          continue
        }

        let fullRepoPatches = fullRepoPatchesMap.get(repo)
        if (fullRepoPatches === undefined) {
          fullRepoPatches = []
          fullRepoPatchesMap.set(repo, fullRepoPatches)
        }
        fullRepoPatches.push(...repoPatches)
      }
    }

    if (unusedIgnoreCommits.size > 0) {
      throw new Error('unused --ignoreCommits entries: ' + Array.from(unusedIgnoreCommits))
    }

    await pruneUnusedSkipEntries(skippedPatchesDir, usedSkipEntries)

    log('===========================')

    for (let extraPatchesDir of [prerequisitePatchesDir, additionalPatchesDir]) {
      for (let [repoPath, repoPatches] of extraPatchesDir.patchMap) {
        let repo = mapGet(repoPathProjectNameMap, repoPath)
        let fullRepoPatches = fullRepoPatchesMap.get(repo)
        if (fullRepoPatches === undefined) {
          fullRepoPatches = []
          fullRepoPatchesMap.set(repo, fullRepoPatches)
        }
        fullRepoPatches.push(
          ...repoPatches.toSorted((a, b) => {
            return compareStrings(a.srcFilePath, b.srcFilePath)
          }),
        )
      }
    }

    let patchedRepos: PatchedRepo[] = []
    let repoNames = Array.from(fullRepoPatchesMap.keys()).sort()

    for (let repoName of repoNames) {
      let patches = mapGet(fullRepoPatchesMap, repoName)
      assert(patches.length > 0)
      let repoPath = mapGet(projectNamePathMap, repoName)
      log(chalk.bold(repoPath))

      let baseRevision = await spawnGit(repoPath, ['rev-parse', 'HEAD'])
      assert(baseRevision.endsWith('\n'))
      baseRevision = baseRevision.slice(0, -1)

      let prerequisitePatches: Patch[] = []
      let additionalPatches: Patch[] = []
      patches = patches.filter(patch => {
        switch (patch.type) {
          case PatchType.Additional:
            additionalPatches.push(patch)
            return false
          case PatchType.Prerequisite:
            prerequisitePatches.push(patch)
            return false
        }
        return true
      })

      // any failure past this point can leave the repo partially patched
      try {
        await applyExtraPatches(repoPath, prerequisitePatches)
        let hasAppliedPrerequisites = (await spawnGit(repoPath, ['rev-parse', 'HEAD'])) !== baseRevision + '\n'

        for (let patchObj of patches) {
          let patch = patchObj.patchContents
          let subjectStartMarker = '\nSubject: '
          let subjectStart = patch.indexOf(subjectStartMarker)
          assert(subjectStart > 0)
          subjectStart += subjectStartMarker.length
          let headerEnd = patch.indexOf('\n\n')
          assert(headerEnd > subjectStart)
          let subject = patch.substring(subjectStart, headerEnd).replaceAll('\n', '')

          let amRes: AmResult
          try {
            amRes = await gitAm(repoPath, patch)
          } catch (e) {
            log(`\nUnable to apply "${subject}" (path: '${(patchObj.replacementPatch ?? patchObj).srcFilePath}')`)
            throw e
          }
          log(amRes.out.slice(0, -1))

          if (amRes.isAlreadyApplied) {
            if (hasAppliedPrerequisites) {
              // it's unknown whether the patch is in the base revision or in a prerequisite patch
              log(`\nAlready applied: "${subject}" (path: '${(patchObj.replacementPatch ?? patchObj).srcFilePath}')`)
              throw new Error(`already applied patch in ${repoPath}, which has prerequisite patches`)
            }
            let replacement = patchObj.replacementPatch
            if (replacement !== undefined) {
              // original patch is already in patches-to-skip
              await fs.rm(replacement.srcFilePath)
              log(`removed already applied replacement patch ${replacement.srcFilePath}`)
              continue
            }
            let dstDir = path.join(skippedPatchesDir.dirPath, repoPath)
            await fs.mkdir(dstDir, { recursive: true })
            let src = patchObj.srcFilePath
            let dst = path.join(dstDir, path.basename(src))
            await fs.copyFile(src, dst, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
            log(`copied ${src} to ${dst}`)
          }
        }

        await applyExtraPatches(repoPath, additionalPatches)
      } catch (e) {
        await onPatchApplicationFailure(patchedRepos, repoPath, baseRevision, e)
      }

      if ((await spawnGit(repoPath, ['rev-parse', 'HEAD'])) !== baseRevision + '\n') {
        patchedRepos.push({ path: repoPath, baseRevision })
      } else {
        log(`${repoPath} is unchanged`)
      }
    }

    {
      let origPatchesDir = path.join(flags.outDir, 'original-patches')
      await fs.rm(origPatchesDir, { recursive: true, force: true })
      await fs.mkdir(origPatchesDir, { recursive: true })
      let writes: Promise<void>[] = []
      for (let dir of bulletinDirs) {
        let dstDir = path.join(origPatchesDir, dir.yearMonth)
        await fs.mkdir(dstDir)
        for (let jsonPath of [dir.bulletinJsonPath, dir.patchIndexJsonPath]) {
          let prettyJson = JSON.stringify(JSON.parse(await readFile(jsonPath)), null, 2)
          writes.push(fs.writeFile(path.join(dstDir, path.basename(jsonPath)), prettyJson))
        }
        let baseBulletinPath = dir.bulletinJsonPath.slice(0, -'json'.length)
        for (let file of [baseBulletinPath + 'csv', baseBulletinPath + 'html']) {
          writes.push(fs.copyFile(file, path.join(dstDir, path.basename(file))))
        }
        let dstPatchesDir = path.join(dstDir, 'patches')
        if (dir.type === BulletinType.FinalSigned) {
          writes.push(spawnAsyncNoOut('cp', ['-r', dir.patchesDirPath, dstPatchesDir]))
        } else {
          let patches = yearMonthOrigPatches.get(dir.yearMonth)
          if (patches !== undefined) {
            await fs.mkdir(dstPatchesDir)
            for (let patch of patches) {
              writes.push(fs.copyFile(patch, path.join(dstPatchesDir, path.basename(patch))))
            }
          }
        }
      }
      await Promise.all(writes)
    }

    if (!flags.keepTempDir) {
      await fs.rm(tmpDir, { recursive: true })
    }

    log('')

    let processedPatchesDir = path.join(flags.outDir, 'processed-patches')
    await fs.rm(processedPatchesDir, { recursive: true, force: true })
    await fs.mkdir(processedPatchesDir, { recursive: true })

    await Promise.all(
      patchedRepos.map(async e =>
        spawnGit(e.path, [
          'format-patch',
          '--keep-subject',
          '--zero-commit',
          '--full-index',
          '--no-signature',
          '--output-directory',
          path.join(processedPatchesDir, e.path),
          e.baseRevision,
        ]),
      ),
    )

    await Promise.all(patchedRepos.map(async e => spawnGit(e.path, ['checkout', '--quiet', e.baseRevision])))

    {
      let cveInfoMap = new Map<string, Set<string>>() // severity -> CVEs

      let patchPaths = await Array.fromAsync(listFilesRecursive(processedPatchesDir))
      await Promise.all(
        patchPaths.map(async patchPath => {
          assert(patchPath.endsWith('.patch'))
          let patch = await readFile(patchPath)
          let searchStartIdx = 0
          for (;;) {
            let cveInfoHeaderIdx = patch.indexOf(CVE_INFO_HEADER, searchStartIdx)
            if (cveInfoHeaderIdx < searchStartIdx) {
              return
            }
            let cveInfoStart = cveInfoHeaderIdx + CVE_INFO_HEADER.length
            let cveInfoEnd = patch.indexOf('\n', cveInfoStart)
            assert(cveInfoEnd > cveInfoStart)
            let cveInfoStr = patch.substring(cveInfoStart, cveInfoEnd)
            let cveInfo = cveInfoStr.split(CVE_INFO_ITEM_SEPARATOR)
            assert(cveInfo.length >= 2)
            let [cve, severityStr] = cveInfo
            assert(severityStr.startsWith(CVE_INFO_SEVERITY_PREFIX))
            let severity = severityStr.substring(CVE_INFO_SEVERITY_PREFIX.length)
            updateMultiSet(cveInfoMap, severity, cve)
            searchStartIdx = cveInfoEnd
          }
        }),
      )

      let collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

      let cveInfoStr =
        Array.from(cveInfoMap.entries())
          .map(([severity, cves]) => {
            return severity + '\n' + Array.from(cves).toSorted(collator.compare).join('\n')
          })
          .toSorted()
          .join('\n\n') + '\n'
      await fs.writeFile(path.join(processedPatchesDir, 'cve-info.txt'), cveInfoStr)

      let androidVersion = baseAndroidVersion.toUpperCase().replaceAll('.0.0', '').replaceAll('-', ' ')
      let months = bulletinDirs
        .map(dir => dir.yearMonth)
        .toSorted()
        .map(s => getYearMonthFull(s))
      let cveInfoHtml = ''
      if (months.length >= 2) {
        let monthsList = months.slice(0, -1).join(', ') + ' and ' + months[months.length - 1]
        cveInfoHtml =
          '                    ' +
          `<p>All of the Android ${androidVersion} security patches from the current ${monthsList} ` +
          `Android Security Bulletins are included in the security preview release. List of additional fixed CVEs:</p>` +
          '\n\n'
      }
      cveInfoHtml += '                    <ul>\n'
      cveInfoHtml +=
        Array.from(cveInfoMap.entries())
          .map(([severity, cves]) => {
            if (severity === 'Unknown') {
              severity = 'Unclassified'
            }
            return (
              '                        <li>' +
              severity +
              ': ' +
              Array.from(cves).toSorted(collator.compare).join(', ') +
              '</li>'
            )
          })
          .toSorted()
          .join('\n') + '\n                    </ul>\n'
      await fs.writeFile(path.join(processedPatchesDir, 'cve-info-html-fragment.txt'), cveInfoHtml)
    }

    let applyScript = [
      '#!/bin/bash',
      '',
      'set -e',
      '[[ $# -ne 1 ]] && (echo expected OS checkout root as the single argument; exit 1)',
      'BASE_DIR=$(realpath $(dirname "$0"))',
      'CHECKOUT_ROOT=$(realpath $1)',
      '',
      'readonly patched_repos=(',
      ...patchedRepos.map(e => `    ${e.path}`).toSorted(),
      ')',
      '',
      'for repo in ${patched_repos[@]}; do',
      '    echo',
      '    echo Patching $repo',
      '    git -C $CHECKOUT_ROOT/$repo am --whitespace=nowarn $BASE_DIR/$repo/*.patch',
      'done',
      '',
      `sed -i 's/for channel in ("beta", "stable", "alpha", "testing"):/for channel in ("beta-security-preview", "stable-security-preview", "alpha-security-preview", "testing-security-preview"):/g' $CHECKOUT_ROOT/script/generate-metadata`,
      'echo',
      'echo Patched $CHECKOUT_ROOT/script/generate-metadata',
      '',
    ].join('\n')

    await fs.writeFile(path.join(processedPatchesDir, 'apply.sh'), applyScript, { mode: 0o700 })

    let outStatus = await spawnGit(flags.outDir, ['status', '--short'])
    if (outStatus === '') {
      log(`${flags.outDir} is unchanged`)
    } else {
      let commitMessage = flags.commitTitle
      if (commitMessage === undefined) {
        let fileName = path.basename(flags.bulletinSource[flags.bulletinSource.length - 1])
        commitMessage = fileName.substring(0, fileName.indexOf('.'))
      }
      await spawnGitNoOut(flags.outDir, ['add', flags.outDir])
      let commitOut = await spawnGit(flags.outDir, ['commit', '--message', commitMessage])
      log(commitOut)
    }
  }
}

async function readPatchesFromFinalBulletinDir(dir: BulletinDir) {
  assert(dir.type === BulletinType.FinalSigned)
  let res = new Map<string, string>()
  for await (let patchPath of listFilesRecursive(dir.patchesDirPath)) {
    let contents = await readFile(patchPath)
    let lineEnd = contents.indexOf('\n')
    assert(lineEnd > 0, contents)
    let firstLine = contents.slice(0, lineEnd)
    assert(firstLine.length === 70, firstLine)
    let prefix = 'From '
    let suffix = ' Mon Sep 17 00:00:00 2001'
    assert(firstLine.startsWith(prefix))
    assert(firstLine.endsWith(suffix))
    let commitHash = firstLine.slice(prefix.length, firstLine.length - suffix.length)
    assertIsFullCommitHash(commitHash)
    res.set(commitHash, patchPath)
  }
  return res
}

interface AmResult {
  out: string
  isAlreadyApplied: boolean
}

async function gitAm(repoPath: string, patch: string): Promise<AmResult> {
  let out: string
  try {
    out = await spawnAsyncStdin(
      'git',
      ['-C', repoPath, 'am', '--3way', '--whitespace=nowarn'],
      Buffer.from(patch),
      line => line === 'warning: reading patches from stdin/tty...',
    )
  } catch (e) {
    try {
      await spawnGit(repoPath, ['am', '--abort'])
    } catch (err) {
      log(`am --abort failed in ${repoPath}: ${err}`)
    }
    throw e
  }
  assert(out.endsWith('\n'))
  return { out, isAlreadyApplied: out.includes('No changes -- Patch already applied.') }
}

async function applyExtraPatches(repoPath: string, patches: Patch[]) {
  for (let patchObj of patches) {
    try {
      let amRes = await gitAm(repoPath, patchObj.patchContents)
      if (amRes.isAlreadyApplied) {
        await fs.rm(patchObj.srcFilePath)
        log(amRes.out)
        log(`removed already applied patch ${patchObj.srcFilePath}`)
      } else {
        log(`${PatchType[patchObj.type]} patch: ${amRes.out.slice(0, -1)}`)
      }
    } catch (e) {
      log(`Unable to apply ${PatchType[patchObj.type].toLowerCase()} patch: '${patchObj.srcFilePath}'`)
      throw e
    }
  }
}

async function onPatchApplicationFailure(
  patchedRepos: PatchedRepo[],
  repoPath: string,
  baseRevision: string,
  originalError: unknown,
): Promise<never> {
  patchedRepos.push({ path: repoPath, baseRevision })
  if (await confirm({ message: 'Discard applied patches?' })) {
    try {
      await Promise.all(patchedRepos.map(async e => spawnGit(e.path, ['checkout', '--quiet', e.baseRevision])))
      log('Discarded applied patches')
    } catch (err) {
      log(`failed to discard applied patches: ${err}`)
    }
  }
  throw originalError
}

const CVE_INFO_HEADER = '\nCVE-Info: '
const CVE_INFO_ITEM_SEPARATOR = ' | '
const CVE_INFO_SEVERITY_PREFIX = 'Severity: '
const CVE_INFO_TYPE_PREFIX = 'Type: '

enum PatchType {
  Additional,
  Regular,
  Replacement,
  Prerequisite,
  Skipped,
}

interface Patch {
  patchContents: string // won't be same as contents of srcFilePath in some cases due to editing
  srcFilePath: string
  type: PatchType
  replacementPatch?: Patch
}

interface PatchesDir {
  dirPath: string
  // repo path -> repo patches
  patchMap: Map<string, Patch[]>
}

async function readPatchesDir(dirPath: string, type: PatchType) {
  if (!(await isDirectory(dirPath))) {
    return { dirPath, patchMap: new Map() } as PatchesDir
  }

  let patchMap = new Map<string, Patch[]>()
  for await (let filePath of listFilesRecursive(dirPath)) {
    if (!filePath.endsWith('.patch')) {
      continue
    }
    let patch = {
      patchContents: await readFile(filePath),
      srcFilePath: filePath,
      type,
    } as Patch
    updateMultiMap(patchMap, path.dirname(path.relative(dirPath, filePath)), patch)
  }
  return { dirPath, patchMap } as PatchesDir
}

async function pruneUnusedSkipEntries(skippedPatchesDir: PatchesDir, usedSkipEntries: Map<string, string[]>) {
  let dirPath = skippedPatchesDir.dirPath
  for (let [repoPath, repoPatches] of skippedPatchesDir.patchMap) {
    let usedPatchPaths = new Set(usedSkipEntries.get(repoPath) ?? [])
    for (let patch of repoPatches) {
      if (!usedPatchPaths.has(patch.srcFilePath)) {
        await fs.rm(patch.srcFilePath)
        log('removed unused entry from patches-to-skip: ' + path.relative(dirPath, patch.srcFilePath))
        let replacement = patch.replacementPatch
        if (replacement !== undefined) {
          await fs.rm(replacement.srcFilePath)
          log('removed the corresponding entry from replacement-patches')
        }
      }
    }
  }
  if (await isDirectory(dirPath)) {
    await removeEmptyDirsRecursive(dirPath, dir => {
      log('removed empty patches-to-skip dir: ' + path.relative(dirPath, dir))
    })
  }
}

function getYearMonthFull(yearMonth: string) {
  let parts = yearMonth.split('-')
  assert(parts.length === 2, yearMonth)
  let monthNumber = Number(parts[1])
  let date = new Date(2000, monthNumber - 1, 1)
  return date.toLocaleString('en-US', { month: 'long' }) + ' ' + parts[0]
}

enum BulletinType {
  Beta,
  FinalSigned,
}

interface BulletinDir {
  type: BulletinType
  yearMonth: string
  baseDir: string
  bulletinJsonPath: string
  patchIndexJsonPath: string
  patchesDirPath: string // directory if BulletinType is Beta, zip if BulletinType is FinalSigned
}

interface XmlElement {
  $: Record<string, string>
}

interface PatchedRepo {
  path: string
  baseRevision: string
}

interface SecurityBulletinPatchesIndex {
  patches: { [tag: string]: SecurityBulletinPatches }
}

interface SecurityBulletinPatches {
  branch: string
  projects: RepoPatches[]
}

interface RepoPatches {
  repo: string
  shas: string[]
}

interface BulletinInfo {
  title: string
  bulletin_id: string
  published: string
  vulnerabilities: Vulnerability[]
}

interface Vulnerability {
  bulletin_id: string
  CVE?: string
  area: string
  component: string
  subcomponent?: string
  patch_level: string
  android_id: string
  type?: string
  severity: string
  aosp_versions: string[]
  tech_details: string
  fix_details?: string
  version_data?: { [versionName: string]: VulnVersionData }
}

interface VulnVersionData {
  type: string
  severity: string
  patch_links: string[]
  branches: VulnVersionBranchData[]
}

interface VulnVersionBranchData {
  name: string
  projects: VulnProjectData[]
}

interface VulnProjectData {
  repo: string
  shas: string[]
}
