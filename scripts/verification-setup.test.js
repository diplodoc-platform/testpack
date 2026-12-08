'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');

const {manualComparisonName} = require('./verification-setup');

const env = {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_RUN_ID: '456',
    GITHUB_RUN_ATTEMPT: '2',
    REPOSITORY_NAME: 'tabs-extension',
    PR_NUMBER: '192',
    PROFILE: 'document-transform',
    EXPECTED_SHA: 'a'.repeat(40),
};
const metadata = {baseSha: 'b'.repeat(40), metapackageSha: 'c'.repeat(40)};
const receipt =
    'Trusted manual comparison 456-2-4736fcb0c6d37d094b840a85fe3dc3d9fb4b39e1f3fe940969bf3740179da1c6';

test('the trusted job identity matches the Morning contract', () => {
    assert.equal(manualComparisonName(env, metadata), receipt);
    for (const [key, value] of [
        ['REPOSITORY_NAME', 'other-extension'],
        ['PR_NUMBER', '193'],
        ['PROFILE', 'ecosystem'],
        ['EXPECTED_SHA', 'e'.repeat(40)],
        ['GITHUB_RUN_ATTEMPT', '3'],
    ]) {
        assert.notEqual(manualComparisonName({...env, [key]: value}, metadata), receipt);
    }
    for (const key of ['baseSha', 'metapackageSha']) {
        assert.notEqual(manualComparisonName(env, {...metadata, [key]: 'e'.repeat(40)}), receipt);
    }
});

test('pull request callers and diagnostics without a PR keep the original job name', () => {
    assert.equal(manualComparisonName({...env, GITHUB_EVENT_NAME: 'pull_request'}, metadata), '');
    assert.equal(manualComparisonName({...env, PR_NUMBER: ''}, metadata), '');
});
