/**
 * Specs for the icon set: the name guard, the icon of one entry of the files tree, and the
 * `data-icon` names of the two pages.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { ICON_NAMES, fileIconKind, isIconName } from '../../dist/renderer/icons.js';

/** The renderer build: the compiled pages and the style sheet of the icon set. */
const renderer = join(dirname(fileURLToPath(import.meta.url)), '..', 'renderer');

describe('the icon names', () => {
  it('accepts the name of every icon of the set, and nothing else', () => {
    for (const name of ICON_NAMES) {
      expect(isIconName(name)).to.equal(true);
    }
    expect(isIconName('nope')).to.equal(false);
    expect(isIconName('constructor')).to.equal(false);
    expect(isIconName('')).to.equal(false);
    expect(isIconName(undefined)).to.equal(false);
  });

  it('names an icon of the set from every data-icon of the two pages', () => {
    for (const page of ['main.html', join('remote', 'index.html')]) {
      const markup = readFileSync(join(renderer, page), 'utf8');
      const names = [...markup.matchAll(/data-icon="([^"]*)"/g)].map((match) => match[1]);
      expect(names.length, page).to.be.greaterThan(0);
      for (const name of names) {
        expect(isIconName(name), `${page} names the icon "${name}"`).to.equal(true);
      }
    }
  });

  it('gives a color to every file format of the set in its style sheet', () => {
    const sheet = readFileSync(join(renderer, 'icons.css'), 'utf8');
    for (const name of ICON_NAMES.filter((candidate) => ['ts', 'js', 'json', 'md', 'html', 'css'].includes(candidate))) {
      expect(sheet, `the icon ${name}`).to.include(`.icon-${name} {`);
    }
  });
});

describe('the icon of one entry of the files tree', () => {
  it('reads a folder as the folder icon', () => {
    expect(fileIconKind('src', true)).to.equal('folder');
    expect(fileIconKind('notes.md', true)).to.equal('folder');
  });

  it('reads the format of the last extension, whatever its case', () => {
    expect(fileIconKind('main.ts', false)).to.equal('ts');
    expect(fileIconKind('MAIN.TS', false)).to.equal('ts');
    expect(fileIconKind('copy-assets.mjs', false)).to.equal('js');
    expect(fileIconKind('preload.cjs', false)).to.equal('js');
    expect(fileIconKind('data.json', false)).to.equal('json');
    expect(fileIconKind('README.md', false)).to.equal('md');
    expect(fileIconKind('index.html', false)).to.equal('html');
    expect(fileIconKind('styles.css', false)).to.equal('css');
    // Only the last extension decides.
    expect(fileIconKind('archive.tar.ts', false)).to.equal('ts');
  });

  it('reads the plain file icon for every other entry', () => {
    expect(fileIconKind('Makefile', false)).to.equal('file');
    expect(fileIconKind('.gitignore', false)).to.equal('file');
    expect(fileIconKind('archive.tar.gz', false)).to.equal('file');
    expect(fileIconKind('icon-16.png', false)).to.equal('file');
    // A name that spells a key of the object prototype stays a plain file.
    expect(fileIconKind('x.constructor', false)).to.equal('file');
    expect(fileIconKind('', false)).to.equal('file');
  });
});
