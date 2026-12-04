#!/usr/bin/env node
'use strict';

// Expo SDK 54's bundled @expo/cli uses the node-tar v7 stream-pipeline API.
// The project pins tar 8.x for security, whose API requires { input }.
// Adapt only this one template-extraction call while preserving Expo's
// existing filter, entry renaming, strip and checksum behavior.

const fs = require('node:fs');
const path = require('node:path');

function findPackageRoot(entry, packageName) {
  let current = path.dirname(entry);
  while (current !== path.dirname(current)) {
    const manifest = path.join(current, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        if (JSON.parse(fs.readFileSync(manifest, 'utf8')).name === packageName) {
          return current;
        }
      } catch {}
    }
    current = path.dirname(current);
  }
  throw new Error(`Unable to locate ${packageName} package root.`);
}

const expoManifest = require.resolve('expo/package.json');
const expoRoot = path.dirname(expoManifest);
const cliManifest = require.resolve('@expo/cli/package.json', { paths: [expoRoot] });
const cliRoot = path.dirname(cliManifest);
const npmFile = path.join(cliRoot, 'build', 'src', 'utils', 'npm.js');

if (!fs.existsSync(npmFile)) {
  throw new Error(`Expo CLI npm helper not found: ${npmFile}`);
}

const tarEntry = require.resolve('tar', { paths: [cliRoot] });
const tarRoot = findPackageRoot(tarEntry, 'tar');
const tarVersion = JSON.parse(fs.readFileSync(path.join(tarRoot, 'package.json'), 'utf8')).version;

if (!tarVersion.startsWith('8.')) {
  console.log(`Expo CLI tar compatibility patch not needed (tar ${tarVersion}).`);
  process.exit(0);
}

let source = fs.readFileSync(npmFile, 'utf8');
const startMarker = 'async function extractNpmTarballAsync(';
const endMarker = 'async function extractNpmTarballFromUrlAsync';
const start = source.indexOf(startMarker);
const end = source.indexOf(endMarker, start + startMarker.length);

if (start < 0 || end < 0) {
  if (source.includes('input: transformStream')) {
    console.log('Expo CLI tar v8 compatibility patch already applied.');
    process.exit(0);
  }
  throw new Error('Unrecognized Expo CLI npm helper; refusing to apply an unsafe patch.');
}

const replacement = `async function extractNpmTarballAsync(stream, props) {
  const { cwd, strip, name, fileList = [], filter } = props;
  await require("fs").promises.mkdir(cwd, { recursive: true });
  const hash = require("crypto").createHash(props.checksumAlgorithm ?? "md5");
  const transformStream = new (require("stream").Transform)({
    transform(chunk, encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  stream.pipe(transformStream);
  const renameEntry = require("./createFileTransform").createEntryResolver(name);
  await require("tar").extract({
    input: transformStream,
    cwd,
    filter,
    onEntry: (entry) => renameEntry(entry),
    strip: strip ?? 1,
  }, fileList);
  return hash.digest("hex");
}

`;

source = source.slice(0, start) + replacement + source.slice(end);
fs.writeFileSync(npmFile, source);
console.log(`Patched Expo CLI ${require(cliManifest).version} for tar ${tarVersion} stream API compatibility.`);
