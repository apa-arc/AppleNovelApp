#!/usr/bin/env node
'use strict';

// Expo SDK 54's bundled @expo/cli uses the node-tar v7 stream-pipeline API.
// The project pins tar 8.x for security, whose API requires { input }.
// Adapt only the tarball extraction function while preserving Expo's
// filter, entry renaming, strip and checksum behavior.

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
const start = source.indexOf(startMarker);

if (start < 0) {
  if (source.includes('input: transformStream')) {
    console.log('Expo CLI tar v8 compatibility patch already applied.');
    process.exit(0);
  }
  throw new Error(`Cannot find extractNpmTarballAsync in ${npmFile}; refusing to patch.`);
}

// In Expo SDK 54, extractNpmTarballFromUrlAsync is declared before this
// function, so using it as an end marker is incorrect. Anchor on this
// function's checksum return and its closing brace instead.
const checksumReturn = source.indexOf('return hash.digest(', start);
if (checksumReturn < 0) {
  throw new Error('Cannot locate Expo CLI tarball checksum return; refusing to patch.');
}
const closingBrace = source.indexOf('\\n}', checksumReturn);
if (closingBrace < 0) {
  throw new Error('Cannot locate end of Expo CLI tarball extraction function; refusing to patch.');
}
const end = closingBrace + 2;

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
  stream.on("error", (error) => transformStream.destroy(error));
  stream.pipe(transformStream);
  const renameEntry = require("./createFileTransform").createEntryResolver(name);
  await require(${JSON.stringify(tarEntry)}).extract({
    input: transformStream,
    cwd,
    filter,
    onEntry: (entry) => renameEntry(entry),
    strip: strip ?? 1,
  }, fileList);
  return hash.digest("hex");
}`;

source = source.slice(0, start) + replacement + source.slice(end);
fs.writeFileSync(npmFile, source);
console.log(`Patched Expo CLI ${require(cliManifest).version} for tar ${tarVersion} stream API compatibility.`);
