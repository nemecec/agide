import { describe, expect, it } from 'vitest';
import { EDITOR_LANGUAGES, languageFor, shebangShell, workerFor } from './languages';
import { EDITOR_LIMITS } from './limits';
import { DEFAULT_EDITOR_SETTINGS, editorSettingsSchema, resolveEditorSettings } from './settings';

describe('languageFor', () => {
  it.each([
    ['src/a.ts', 'typescript'],
    ['src/a.TSX', 'typescript'],
    ['x.mts', 'typescript'],
    ['x.cts', 'typescript'],
    ['x.js', 'javascript'],
    ['x.jsx', 'javascript'],
    ['x.mjs', 'javascript'],
    ['x.cjs', 'javascript'],
    ['Main.kt', 'kotlin'],
    ['build.gradle.kts', 'kotlin'],
    ['lib.rs', 'rust'],
    ['A.java', 'java'],
    ['x.py', 'python'],
    ['x.json', 'json'],
    ['tsconfig.jsonc', 'json'],
    ['x.yml', 'yaml'],
    ['x.yaml', 'yaml'],
    ['README.md', 'markdown'],
    ['x.markdown', 'markdown'],
    ['x.sh', 'shell'],
    ['x.bash', 'shell'],
    ['x.zsh', 'shell'],
    ['Dockerfile', 'dockerfile'],
    ['x.toml', 'ini'],
    ['x.ini', 'ini'],
    ['x.properties', 'ini'],
    ['x.xml', 'xml'],
    ['x.html', 'html'],
    ['x.css', 'css'],
    ['x.sql', 'sql'],
    ['x.go', 'go'],
    ['x.swift', 'swift'],
    ['x.rb', 'ruby'],
    ['x.c', 'c'],
    ['x.cpp', 'cpp'],
    ['x.h', 'c'],
  ])('maps %s to %s', (path, language) => {
    expect(languageFor(path), `the language of ${path}`).toBe(language);
  });

  it('answers plain text for an unknown extension, a name that only ends like an extension and a dotfile', () => {
    expect(languageFor('x.unknown'), 'unknown extension').toBe('plaintext');
    expect(languageFor('Makefile'), 'no extension').toBe('plaintext');
    expect(languageFor('.ts'), 'a dotfile named like an extension has no extension').toBe('plaintext');
    expect(languageFor('dir.ts/file'), 'the directory name is not the file name').toBe('plaintext');
    expect(languageFor('a/Dockerfile.bak'), 'only the exact name Dockerfile').toBe('plaintext');
  });

  it('takes a shell from a #! line only when the name says nothing', () => {
    expect(languageFor('run', { firstLine: '#!/bin/bash' }), 'bash').toBe('shell');
    expect(languageFor('run', { firstLine: '#!/usr/bin/env zsh' }), 'env then zsh').toBe('shell');
    expect(languageFor('run', { firstLine: '#!/usr/bin/env -S bash -e' }), 'env with options').toBe('shell');
    expect(languageFor('run', { firstLine: '#!/usr/bin/env PATH=/x sh' }), 'env with an assignment').toBe('shell');
    expect(languageFor('run', { firstLine: '#!/usr/bin/python3' }), 'python is not a shell').toBe('plaintext');
    expect(languageFor('run', { firstLine: '# bash' }), 'a comment is not a #! line').toBe('plaintext');
    expect(languageFor('x.py', { firstLine: '#!/bin/bash' }), 'the extension wins').toBe('python');
    expect(shebangShell('#!'), 'an empty #! line').toBeUndefined();
  });

  it('never takes a language from the content beyond the first line, and opens a large file as plain text', () => {
    expect(languageFor('x.ts', { bytes: EDITOR_LIMITS.highlightMaxBytes }), 'at the limit').toBe('typescript');
    expect(languageFor('x.ts', { bytes: EDITOR_LIMITS.highlightMaxBytes + 1 }), 'over the limit').toBe('plaintext');
    expect(languageFor('x', { firstLine: '<?xml version="1.0"?>' }), 'content other than #! is ignored').toBe('plaintext');
  });

  it('only answers ids of the list', () => {
    for (const path of ['a.ts', 'a.kt', 'Dockerfile', 'a.zzz']) expect(EDITOR_LANGUAGES, `${path} gets a listed id`).toContain(languageFor(path));
  });
});

describe('workerFor', () => {
  it('gives only json a worker of its own; every label that has a Monaco language service gets the editor worker', () => {
    expect(workerFor('json'), 'json').toBe('json');
    for (const label of ['typescript', 'javascript', 'css', 'scss', 'less', 'html', 'handlebars', 'razor', 'editorWorkerService', 'markdown', 'plaintext', '']) {
      expect(workerFor(label), `the worker of ${label || 'an empty label'}`).toBe('editor');
    }
  });
});

describe('editor settings', () => {
  it('reads absent keys as the defaults and keeps the ones given', () => {
    expect(resolveEditorSettings(undefined), 'no input').toEqual(DEFAULT_EDITOR_SETTINGS);
    expect(resolveEditorSettings({ fontSize: 15, reviewSideBySide: false }), 'given keys').toEqual({ ...DEFAULT_EDITOR_SETTINGS, fontSize: 15, reviewSideBySide: false });
    expect(DEFAULT_EDITOR_SETTINGS.maxModels, 'the model cap of the limits').toBe(EDITOR_LIMITS.maxModels);
  });

  it('refuses unknown keys and values outside the bounds', () => {
    expect(editorSettingsSchema.safeParse({ fontSize: 7 }).success, 'font too small').toBe(false);
    expect(editorSettingsSchema.safeParse({ maxModels: 1 }).success, 'fewer than two models').toBe(false);
    expect(editorSettingsSchema.safeParse({ wordWrapCode: 'bounded' }).success, 'unknown wrap').toBe(false);
    expect(editorSettingsSchema.safeParse({ theme: 'x' }).success, 'unknown key').toBe(false);
    expect(editorSettingsSchema.safeParse({}).success, 'empty').toBe(true);
  });
});

it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('opens %s as text and honors its shell header', (name) => {
  expect(languageFor(`src/${name}`)).toBe('plaintext');
  expect(languageFor(`src/${name}`, { firstLine: '#!/bin/sh' })).toBe('shell');
});
