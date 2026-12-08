#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');

const check = require('./downstream-check');

/**
 * Validate workflow data before checking out or running candidate code.
 * @param {Object} env Workflow input environment.
 * @returns {void} Throws if an input is invalid.
 */
function validateInputs(env) {
    const {REPOSITORY_NAME: repository, EXPECTED_SHA: sha, PROFILE: profile, PR_NUMBER: pr} = env;
    if (!/^[a-f0-9]{40}$/i.test(sha || '')) throw new Error('Invalid candidate SHA');
    if (!/^[a-z0-9-]+$/.test(repository || '') || !check.isSupportedPackage(repository))
        throw new Error('Unsupported repository');
    if (pr && !/^[1-9][0-9]*$/.test(pr)) throw new Error('Invalid PR number');
    if (!['document-transform', 'document-rendering', 'ecosystem'].includes(profile))
        throw new Error('Unsupported verification profile');
}

const SHA = /^[a-f0-9]{40}$/;
const MASTER = 'refs/remotes/origin/master';

function git(root, args) {
    return execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        env: check.withoutGitRepositoryOverrides(),
    }).trim();
}

function head(root, ref = 'HEAD') {
    const sha = git(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!SHA.test(sha)) throw new Error('Invalid Git commit identity');
    return sha;
}

function mergeBase(root, targetSha, candidateSha) {
    const sha = git(root, ['merge-base', '--all', targetSha, candidateSha]);
    if (!SHA.test(sha)) throw new Error('Expected one verified PR merge-base');
    return sha;
}

function pullRequest(env, repo, candidateSha) {
    if (env.GITHUB_EVENT_NAME !== 'pull_request') return null;

    const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    const fullName = `diplodoc-platform/${repo}`;
    if (
        event.repository?.full_name !== fullName ||
        pr?.base?.repo?.full_name !== fullName ||
        !SHA.test(pr.base.sha || '') ||
        pr.head?.sha !== candidateSha ||
        !Number.isSafeInteger(pr.number) ||
        pr.number < 1 ||
        (env.PR_NUMBER && env.PR_NUMBER !== String(pr.number))
    )
        throw new Error('Candidate does not match the GitHub pull request event');

    return pr;
}

function baselineMismatchName(runId, attempt, evidence) {
    if (![runId, attempt].every((value) => /^[1-9][0-9]*$/.test(value || '')))
        throw new Error('Missing workflow run identity');

    const identity = [
        evidence.repository,
        evidence.number,
        evidence.profile,
        evidence.headSha,
        evidence.baseSha,
        evidence.targetSha,
        evidence.metapackageSha,
    ];
    const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return `dependency-baseline-mismatch-${runId}-${attempt}-${digest}`;
}

function manualComparisonName(env, {baseSha, metapackageSha}) {
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || !env.PR_NUMBER) return '';

    const number = Number(env.PR_NUMBER);
    const {GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt} = env;
    if (
        !Number.isSafeInteger(number) ||
        ![runId, attempt].every((value) => /^[1-9][0-9]*$/.test(value || ''))
    )
        throw new Error('Missing manual comparison identity');

    const identity = [
        env.REPOSITORY_NAME,
        number,
        env.PROFILE,
        env.EXPECTED_SHA.toLowerCase(),
        baseSha,
        metapackageSha,
    ];
    const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return `Trusted manual comparison ${runId}-${attempt}-${digest}`;
}

/**
 * Resolve the same frozen metapackage and one trusted baseline for both producers.
 * @param {Object} env Validated workflow input environment.
 * @param {string} candidateRoot Candidate checkout directory.
 * @param {string} metapackageRoot Metapackage checkout directory.
 * @returns {Object} Immutable package revisions and optional mismatch evidence.
 */
function resolveMetadata(
    env,
    candidateRoot = 'candidate-package',
    metapackageRoot = 'metapackage',
) {
    validateInputs(env);
    const candidateSha = head(candidateRoot);
    if (candidateSha !== env.EXPECTED_SHA.toLowerCase())
        throw new Error('Candidate checkout does not match expected SHA');

    const repository = env.REPOSITORY_NAME;
    const packagePath = check.PACKAGE_PATHS[repository];
    const manifest = JSON.parse(fs.readFileSync(path.join(candidateRoot, 'package.json'), 'utf8'));
    if (manifest.name !== check.PACKAGE_NAMES[repository])
        throw new Error(`Unexpected package name for ${repository}`);

    const pr = pullRequest(env, repository, candidateSha);
    const baseSha = mergeBase(
        candidateRoot,
        pr ? pr.base.sha : head(candidateRoot, MASTER),
        candidateSha,
    );
    const metapackageSha = head(metapackageRoot);
    const gitlink = /^160000 commit ([a-f0-9]{40})\t/.exec(
        git(metapackageRoot, ['ls-tree', metapackageSha, '--', packagePath]),
    )?.[1];
    if (!gitlink || head(path.join(metapackageRoot, packagePath)) !== gitlink)
        throw new Error('Workspace package does not match the frozen gitlink');

    let baselineMismatch;
    if (
        pr?.base.ref === 'master' &&
        pr.head.repo?.full_name === pr.base.repo.full_name &&
        pr.user?.login === 'dependabot[bot]' &&
        gitlink !== baseSha &&
        gitlink === head(candidateRoot, MASTER) &&
        baseSha === mergeBase(candidateRoot, gitlink, candidateSha)
    ) {
        baselineMismatch = {
            reason: 'baseline_mismatch',
            repository,
            number: pr.number,
            profile: env.PROFILE,
            headSha: candidateSha,
            baseSha,
            targetSha: gitlink,
            metapackageSha,
        };
    }

    return {
        path: packagePath,
        name: manifest.name,
        baseSha,
        metapackageSha,
        gitlink,
        baselineMismatch,
    };
}

/**
 * Replace just the selected package, using data from the exact standalone checkout.
 * @param {Object} env Package identity and expected revision.
 * @param {string} standaloneRoot Exact standalone checkout directory.
 * @param {string} metapackageRoot Metapackage checkout directory.
 * @returns {void} Throws if either checkout does not match the requested SHA.
 */
function alignWorkspace(env, standaloneRoot, metapackageRoot = 'metapackage') {
    const {REPOSITORY_NAME: repository} = env;
    const sha = env.EXPECTED_SHA?.toLowerCase();
    if (!check.isSupportedPackage(repository) || !SHA.test(sha || ''))
        throw new Error('Invalid workspace revision input');

    const source = path.resolve(standaloneRoot);
    const target = path.join(metapackageRoot, check.PACKAGE_PATHS[repository]);
    if (head(source) !== sha) throw new Error('Standalone workspace input changed');
    if (head(target) !== sha) {
        git(target, ['fetch', '--no-tags', source, sha]);
        git(target, ['checkout', '--quiet', '--detach', sha]);
    }
    if (head(target) !== sha) throw new Error('Workspace package does not match expected SHA');
}

function main(command, env = process.env) {
    if (command === 'validate') return validateInputs(env);
    if (command === 'align') return alignWorkspace(env, env.STANDALONE_ROOT);
    if (command !== 'metadata') throw new Error('Expected validate, metadata or align command');

    const metadata = resolveMetadata(env);
    const mismatch = metadata.baselineMismatch;
    let artifact = '';
    if (mismatch) {
        artifact = baselineMismatchName(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, mismatch);
        fs.writeFileSync('baseline-mismatch.json', JSON.stringify(mismatch, null, 2) + '\n');
    }
    fs.appendFileSync(
        env.GITHUB_OUTPUT,
        `path=${metadata.path}\nname=${metadata.name}\nbase-sha=${metadata.baseSha}\nmetapackage-sha=${metadata.metapackageSha}\nbaseline-mismatch=${artifact}\nmanual-comparison=${manualComparisonName(env, metadata)}\n`,
    );
    fs.appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `Candidate repository: \`${env.REPOSITORY_NAME}\`\n\nCandidate package: \`${metadata.name}\`\n\nSubmodule: \`${metadata.path}\` at \`${metadata.gitlink}\`\n\nStandalone baseline SHA: \`${metadata.baseSha}\`\n\nMetapackage SHA: \`${metadata.metapackageSha}\`\n\n` +
            (mismatch
                ? 'Baseline mismatch: refresh this PR against current master and rerun checks.\n'
                : ''),
    );
}

if (require.main === module) main(process.argv[2]);
module.exports = {
    validateInputs,
    resolveMetadata,
    alignWorkspace,
    baselineMismatchName,
    manualComparisonName,
};
