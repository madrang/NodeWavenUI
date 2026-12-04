/**
 * Specs for the known paths: the longest matching folder rule decides, the root covers the whole
 * workspace, ties prefer the later entry, a stored name rides each rule, a `..` segment folds
 * before the match, an absolute rule covers a folder outside the workspace, and the pipeline asks
 * for file patch proposals. The access mode of a path reads its rule, or the ask of a path
 * without a rule.
 */

import { expect } from 'chai';
import {
  matchPathRule,
  pathAccessMode,
  readPathRules,
  decidePermission,
  type PathRule,
} from '../../dist/shared/permissions.js';
import { isWorkspaceConfigPath } from '../../dist/shared/workspace.js';

const ROOT = '/work/testbox';

describe('the known paths', () => {
  it('matches nothing without a rule', () => {
    expect(matchPathRule([], `${ROOT}/src/main.ts`, ROOT)).to.equal(null);
  });

  it('covers everything below a folder rule', () => {
    const rules: readonly PathRule[] = [{ path: 'src', name: '', mode: 'allow' }];
    expect(matchPathRule(rules, `${ROOT}/src/main.ts`, ROOT)?.mode).to.equal('allow');
    expect(matchPathRule(rules, `${ROOT}/src/deep/nested/main.ts`, ROOT)?.mode).to.equal('allow');
    expect(matchPathRule(rules, `${ROOT}/tests/main.spec.ts`, ROOT)).to.equal(null);
  });

  it('keeps a sibling folder with the same name outside the rule', () => {
    const rules: readonly PathRule[] = [{ path: 'src', name: '', mode: 'deny' }];
    expect(matchPathRule(rules, `${ROOT}/src-old/main.ts`, ROOT)).to.equal(null);
  });

  it('lets the longest rule win', () => {
    const rules: readonly PathRule[] = [
      { path: 'src', name: 'Source', mode: 'allow' },
      { path: 'src/secrets', name: 'Secrets', mode: 'deny' },
    ];
    expect(matchPathRule(rules, `${ROOT}/src/main.ts`, ROOT)?.mode).to.equal('allow');
    expect(matchPathRule(rules, `${ROOT}/src/secrets/key.json`, ROOT)?.mode).to.equal('deny');
  });

  it('prefers the later entry on an equal-length tie', () => {
    const rules: readonly PathRule[] = [
      { path: 'src', name: '', mode: 'allow' },
      { path: 'src', name: '', mode: 'deny' },
    ];
    expect(matchPathRule(rules, `${ROOT}/src/main.ts`, ROOT)?.mode).to.equal('deny');
  });

  it('covers the whole workspace through the root rule', () => {
    const rules: readonly PathRule[] = [{ path: '.', name: 'Everything', mode: 'deny' }];
    expect(matchPathRule(rules, `${ROOT}/anything/here.md`, ROOT)?.mode).to.equal('deny');
    expect(matchPathRule(rules, ROOT, ROOT)?.mode).to.equal('deny');
  });

  it('reads the access mode of a path: the mode of its rule, or ask without a rule', () => {
    expect(pathAccessMode([], `${ROOT}/src/main.ts`, ROOT)).to.equal('ask');
    expect(pathAccessMode([], ROOT, ROOT)).to.equal('ask');
    const rules: readonly PathRule[] = [
      { path: '.', name: 'Workspace', mode: 'ask-write' },
      { path: 'src', name: 'Source', mode: 'allow' },
      { path: 'src/secrets', name: 'Secrets', mode: 'deny' },
    ];
    expect(pathAccessMode(rules, ROOT, ROOT)).to.equal('ask-write');
    expect(pathAccessMode(rules, `${ROOT}/docs/readme.md`, ROOT)).to.equal('ask-write');
    expect(pathAccessMode(rules, `${ROOT}/src/main.ts`, ROOT)).to.equal('allow');
    expect(pathAccessMode(rules, `${ROOT}/src/secrets/key.json`, ROOT)).to.equal('deny');
    // A path outside the workspace and its rules asks too.
    expect(pathAccessMode(rules, '/etc/passwd', ROOT)).to.equal('ask');
  });

  it('reads nothing outside the workspace', () => {
    const rules: readonly PathRule[] = [{ path: '.', name: '', mode: 'allow' }];
    expect(matchPathRule(rules, '/etc/passwd', ROOT)).to.equal(null);
  });

  it('folds `..` so a path never climbs out of the folder its name starts with', () => {
    const rules: readonly PathRule[] = [
      { path: 'src', name: 'Source', mode: 'allow' },
      { path: 'src/secrets', name: 'Secrets', mode: 'deny' },
    ];
    expect(matchPathRule(rules, `${ROOT}/src/../../../etc/passwd`, ROOT)).to.equal(null);
    expect(matchPathRule(rules, `${ROOT}/src/sub/../secrets/key.json`, ROOT)?.mode).to.equal('deny');
    expect(matchPathRule(rules, `${ROOT}/src/../.nodewavenui-settings.json`, ROOT)).to.equal(null);
    expect(isWorkspaceConfigPath(`${ROOT}/src/../.nodewavenui-settings.json`, ROOT)).to.equal(true);
    expect(isWorkspaceConfigPath(`${ROOT}/src/.nodewavenui-settings.json`, ROOT)).to.equal(false);
    // A backslash separates the segments of a path of the Windows shape only.
    const windowsRoot = 'C:\\Users\\u\\ws';
    expect(isWorkspaceConfigPath(`${windowsRoot}\\src\\..\\.nodewavenui-settings.json`, windowsRoot)).to.equal(true);
    expect(isWorkspaceConfigPath(`${windowsRoot}\\src\\.nodewavenui-settings.json`, windowsRoot)).to.equal(false);
    // In a path of another shape a backslash is a byte of a name, so the name takes no rule of another folder.
    expect(matchPathRule(rules, `${ROOT}/src\\key.txt`, ROOT)).to.equal(null);
    expect(isWorkspaceConfigPath(`${ROOT}/notes\\..\\.nodewavenui-settings.json`, ROOT)).to.equal(false);
  });

  it('matches a rule that names an absolute path outside the workspace', () => {
    const rules: readonly PathRule[] = [
      { path: '.', name: 'Workspace', mode: 'deny' },
      { path: '/home/user/other', name: 'Other project', mode: 'allow' },
    ];
    expect(matchPathRule(rules, '/home/user/other/src/main.ts', ROOT)?.name).to.equal('Other project');
    expect(matchPathRule(rules, '/home/user/third/src/main.ts', ROOT)).to.equal(null);
    expect(matchPathRule(rules, `${ROOT}/src/main.ts`, ROOT)?.name).to.equal('Workspace');
  });

  it('reads a rule through a backslash path as Windows writes it', () => {
    const rules: readonly PathRule[] = [{ path: 'src', name: '', mode: 'allow' }];
    const windowsRoot = 'C:\\Users\\u\\ws';
    expect(matchPathRule(rules, 'C:\\Users\\u\\ws\\src\\main.ts', windowsRoot)?.mode).to.equal('allow');
    expect(matchPathRule(rules, 'C:\\Users\\u\\ws\\src\\..\\..\\Windows\\win.ini', windowsRoot)).to.equal(null);
  });

  it('matches no rule for a path that is not absolute', () => {
    const rules: readonly PathRule[] = [{ path: '.', name: '', mode: 'allow' }];
    expect(matchPathRule(rules, 'src/main.ts', ROOT)).to.equal(null);
    expect(matchPathRule(rules, '', ROOT)).to.equal(null);
  });

  it('drops damaged entries from a stored list and reads a missing name as empty', () => {
    expect(readPathRules('nope')).to.deep.equal([]);
    expect(readPathRules([{ path: 'src' }, { path: 'src', mode: 'allow' }, { path: 3, mode: 'deny' }])).to.deep.equal([
      { path: 'src', name: '', mode: 'allow' },
    ]);
    expect(readPathRules([{ path: 'docs', name: 'Handbook', mode: 'ask-write' }])).to.deep.equal([
      { path: 'docs', name: 'Handbook', mode: 'ask-write' },
    ]);
  });

  it('asks the agent for a file patch proposal', () => {
    const decision = decidePermission('agent', 'propose', { kind: 'file', path: '/work/x.md' }, []);
    expect(decision).to.equal('ask');
  });
});
